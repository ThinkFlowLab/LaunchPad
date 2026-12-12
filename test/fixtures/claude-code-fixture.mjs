import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readTask } from '../../dist/tasks/repo/tasks.js';
import { TaskRecords } from '../../dist/tasks/service.js';
import { Redactor, TaskError } from '../../dist/agent/common.js';
import { claudeCodeRuntime } from '../../dist/harness/claude-code-protocol.js';
import { claudeBinary } from '../../dist/harness/claude-code.js';
import { fixtureStore } from './database-fixture.mjs';
import { scriptedRoles } from './scripted-roles.mjs';
import { seed } from './store.mjs';
import { copyGet } from './identity-copies.mjs';

export const tool = name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true } } });
export const model = 'claude-sonnet-4-5-20250929';

export async function claudeFixture(t, { mode = 'normal', native = false, respond, gatewayStatus = 200, wrongModel = false, extraEnv } = {}) {
  const base = join(tmpdir(), 'claude-tests');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  chmodSync(base, 0o700);
  const root = mkdtempSync(join(base, 'run-'));
  chmodSync(root, 0o700);
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  chmodSync(sessionsDir, 0o700);

  const s = await fixtureStore(join(root, 'db'), randomBytes(32), { readWorkers: 0 });
  const old = process.env.BOT_CLAUDE_CODE_CONFIG;
  let server;
  t.after(async () => {
    try {
      if (server?.listening) await new Promise(done => { server.close(done); server.closeAllConnections(); });
      // The store still needs its files while the final PostgreSQL writes drain.
      await s.closeAsync();
    } finally {
      if (old === undefined) delete process.env.BOT_CLAUDE_CODE_CONFIG;
      else process.env.BOT_CLAUDE_CODE_CONFIG = old;
      rmSync(root, { recursive: true, force: true });
    }
  });

  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','fixture/OpenToday','o','a')");
  await scriptedRoles(s, 'r');
  await seed(s, "INSERT INTO repositories VALUES('other','private/other','o','a')");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,attempt) VALUES('t','r','task.request','running','Claude protocol fixture','{}',1)");
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('o','other','task.request','running','Secret other task','{}')");
  const records = new TaskRecords(s);
  await records.contract('t', { goal: 'read a random fact ' + randomBytes(16).toString('hex'), scope: ['fixture'], criteria: ['Read via broker'], endpoint: 'report' });

  let modelCalls = 0;
  server = createServer(async (req, res) => {
    try {
      const token = req.headers['x-api-key'];
      assert.equal(token, 'service-key-fixture-170');
      if (req.url.startsWith('/v1/models')) {
        res.writeHead(gatewayStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: wrongModel ? 'unavailable' : model }] }));
        return;
      }
      modelCalls++;
      if (respond) { await respond(req, res, modelCalls, s); return; }
      res.writeHead(mode === 'rate_error' ? 429 : 503);
      res.end('{}');
    } catch {
      res.writeHead(401);
      res.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const file = join(root, 'config.json');
  const credentialFile = join(root, 'service.key');
  writeFileSync(credentialFile, 'service-key-fixture-170', { mode: 0o600 });
  const config = {
    command: native ? claudeBinary() : resolve('test/fixtures/claude-code.mjs'),
    version: claudeCodeRuntime.version,
    stateDirectory: sessionsDir,
    model,
    timeoutMs: native ? 30_000 : 5000,
    ...(extraEnv ? { env: extraEnv } : {}),
    provider: { baseUrl: 'http://127.0.0.1:' + server.address().port, credentialFile },
  };
  writeFileSync(file, JSON.stringify(config));
  process.env.BOT_CLAUDE_CODE_CONFIG = file;

  const spec = {
    store: s,
    task: await readTask(s, 't'),
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Execute only the assigned protocol probe.',
    prompt: JSON.stringify({ task_ref: 'task:t', fixture_mode: mode }),
    maxTurns: 8,
    tools: [tool('read_task_record'), tool('finish')],
    finish: {
      name: 'finish',
      validate: v => {
        if (!v?.summary) throw new TaskError('role_result_invalid', 'retry_wait');
        return v;
      },
    },
  };
  const cliHome = st => join(config.stateDirectory, 'tasks', st.stateWorkspaceId, 'cli-state', st.sessionKey, 'home');
  return {
    s,
    spec,
    root,
    config,
    file,
    cliHome,
    async reloadTask() { spec.task = await readTask(s, 't'); },
    get modelCalls() { return modelCalls; },
    state(role = 'dev') {
      const row = copyGet(s, 'SELECT harness_state FROM role_instances WHERE role=?', role);
      return row?.harness_state ? JSON.parse(row.harness_state) : {};
    },
  };
}
