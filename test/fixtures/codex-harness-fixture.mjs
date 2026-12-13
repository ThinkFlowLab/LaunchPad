import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, chmodSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { historyData } from '../../dist/storage/payloads.js';
import { TaskRecords } from '../../dist/tasks/service.js';
import { Redactor } from '../../dist/agent/common.js';
import { fixtureStore } from './database-fixture.mjs';
import { scriptedRoles } from './scripted-roles.mjs';
import { openStore, seed } from './store.mjs';
import { copyGet, copyAll } from './identity-copies.mjs';

export const tool = name => ({ type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {}, additionalProperties: true } } });

export async function fixture(t, env = {}, config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bot-codex-'));
  chmodSync(root, 0o700);
  const sessionsDir = join(root, 'sessions');
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  const key = randomBytes(32), file = join(root, 'db'), home = join(root, 'codex-home');
  let s = await fixtureStore(file, key, { readWorkers: 0 });
  await seed(s, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','a','github_app','1','{}','now')");
  await seed(s, "INSERT INTO repositories VALUES('r','fixture/OpenToday','o','a')");
  await scriptedRoles(s, 'r');
  await seed(s, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','r','task.request','running','codex fixture','{}')");
  await new TaskRecords(s).contract('t', { goal: 'codex fixture', scope: ['fixture'], criteria: ['Read the task fact'], endpoint: 'artifact' });
  const path = join(root, 'codex.json');
  const configure = (e = env, c = config) =>
    writeFileSync(
      path,
      JSON.stringify({
        command: process.execPath,
        args: [resolve('test/fixtures/codex-app-server.mjs'), 'app-server'],
        env: { CODEX_HOME: home, ...e },
        stateDirectory: sessionsDir,
        version: '0.166.0',
        timeoutMs: 15000,
        cancelGraceMs: 800,
        toolStartupMs: 5000,
        ...c,
      }),
    );
  configure();
  const old = process.env.BOT_CODEX_CONFIG;
  process.env.BOT_CODEX_CONFIG = path;
  t.after(async () => {
    await s.closeAsync();
    if (old === undefined) delete process.env.BOT_CODEX_CONFIG;
    else process.env.BOT_CODEX_CONFIG = old;
    rmSync(root, { recursive: true, force: true });
  });
  const spec = {
    store: s,
    task: copyGet(s, "SELECT * FROM tasks WHERE id='t'"),
    redactor: new Redactor(),
    guard: async () => {},
    system: 'Fixture role',
    prompt: 'Read task:t and submit finish',
    tools: [tool('read_task_record'), tool('finish')],
    execute: async () => ({ fact: 'task fact' }),
    finish: { name: 'finish', validate: v => { assert.equal(typeof v.summary, 'string'); return v; } },
  };
  const lines = name => (existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  return {
    get s() { return s; },
    root,
    spec,
    home,
    configure,
    lines,
    state: role => JSON.parse(copyGet(s, 'SELECT harness_state FROM role_instances WHERE role=?', role ?? 'dev').harness_state),
    events: () => copyAll(s, "SELECT data FROM task_history WHERE type='harness_event' ORDER BY id").map(r => JSON.parse(r.data)),
    runEvents: () => Promise.all(copyAll(s, "SELECT type,data FROM task_history WHERE type='role_run_event' ORDER BY id").map(async r => JSON.parse(await historyData(s, r)))),
    get reads() { return copyGet(s, "SELECT count(*) n FROM task_history WHERE type='role_record_read' AND json_extract(data,'$.via')='gateway'").n; },
    async reopen() { await s.closeAsync(); s = await openStore(file, key, { readWorkers: 0 }); return { ...spec, store: s, task: copyGet(s, "SELECT * FROM tasks WHERE id='t'") }; },
  };
}

export const results = s => copyGet(s, "SELECT count(*) n FROM task_history WHERE type='role_result'").n;
export const DEFAULT_CANCEL_GRACE_MS = 5000;
export const TERMINAL_GRACE_MS = 15_000;
export const HANG_MS = 120_000;
