import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, pgPlan, pgStatements, seed, storeDatabaseUrl } from '../../../fixtures/store.mjs';
import { testDatabase } from '../../../fixtures/postgres.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { addUsage, insertBlob, lockBlob } from '../../../../dist/storage/repo/trajectories.js';
import { Database } from '../../../../dist/db/database.js';
import { StorageReport } from '../../../../dist/app/storage.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { operationId, Redactor } from '../../../../dist/agent/common.js';
import { DEFAULT_TRAJECTORY_ORPHAN_SWEEP_MS, MIN_TRAJECTORY_ORPHAN_SWEEP_MS, resolveTrajectoryOrphanSweepMs, runScope, Trajectories, TrajectoryError } from '../../../../dist/storage/trajectories.js';
import { blobValue, insertTaskLog, logContent, modelSnapshot, operationResult, storedInput } from '../../../../dist/storage/payloads.js';
import { beginRun, endRun, taskTrace, traceSource, traceSnapshot } from '../../../../dist/tasks/trace.js';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

const key = Buffer.alloc(32, 7);
function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'trajectories-')), path = join(directory, 'control.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, path };
}
async function seedProject(store) {
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/project','10','a')");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','101','task.request','running','Fixture','{}')");
}
// The index of the files is in PostgreSQL (design/postgresql W2 §4.6).
const fileOf = async (store, ref) => (await store.pg.sql`SELECT * FROM trajectory_files WHERE id=${ref.split(':')[0]}`)[0];
const fileCount = async (store, column, value) => (await store.pg.sql`SELECT count(*)::int AS n FROM trajectory_files WHERE ${store.pg.sql(column)} = ${value}`)[0].n;
// A project's totals as the storage page shows them, once this process wrote the changes it holds.
async function total(store, repository, kind) {
  await store.trajectories.usage.flush();
  const [row] = await store.pg.sql`SELECT count, bytes FROM trajectory_usage WHERE repository_id=${repository} AND kind=${kind}`;
  return row ? { count: row.count, bytes: row.bytes } : { count: 0, bytes: 0 };
}
const usageRows = async (store, repository) => { await store.trajectories.usage.flush(); return (await store.pg.sql`SELECT count(*)::int AS n FROM trajectory_usage WHERE repository_id=${repository}`)[0].n; };

test('file and Blob indexes commit even while a task transaction holds the only pooled connection', async t => {
  const { directory } = database(t);
  const { url } = await testDatabase(t);
  const pg = new Database({ url, applicationName: 'test-trajectory-index', max: 1, idleInTransactionTimeoutMs: 5_000 });
  const trajectories = new Trajectories(pg, { id: () => 'test-owner', orphaned: async () => [] }, join(directory, 'trajectories'));
  const rollback = new Error('roll back the task transaction');
  const scope = runScope('101', 't', 'run-1');
  let ref, hash;
  try {
    await assert.rejects(pg.transaction(async sql => {
      ref = trajectories.append(scope, 'event', 'snapshot', { value: 'snapshot' });
      await trajectories.indexed(ref);
      hash = (await trajectories.putBlob({ value: 'payload' }, '101')).$blob;
      const [blob] = await sql`SELECT sha256 FROM trajectory_blobs WHERE repository_id='101' AND sha256=${hash}`;
      assert.equal(blob.sha256, hash, 'putBlob has committed the index when it returns');
      trajectories.close(scope.key);
      await trajectories.settle();
      const [entry] = await sql`SELECT records FROM trajectory_files WHERE id=${ref.split(':')[0]}`;
      assert.equal(entry.records, 1);
      throw rollback;
    }), error => error === rollback);
    assert.deepEqual((await trajectories.read(ref)).data, { value: 'snapshot' });
    assert.equal(await trajectories.blobIndexed('101', hash), true);
  } finally {
    try { await trajectories.drain(); } finally { await pg.close(); }
  }
});

test('project cleanup waits for an in-flight registration of the same blob by another project', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const value = { content: 'shared by two projects' };
  const { $blob: hash, bytes } = await store.trajectories.putBlob(value, '101');
  const registered = Promise.withResolvers(), commit = Promise.withResolvers();
  const registering = store.pg.transaction(async sql => {
    await lockBlob(sql, hash);
    await insertBlob(sql, '102', hash, bytes);
    registered.resolve();
    await commit.promise;
  });
  await Promise.race([registered.promise, registering]);
  const removing = store.trajectories.remove({ repository_id: '101' });
  try {
    for (let i = 0; i < 100 && await store.trajectories.blobIndexed('101', hash); i++) await setTimeout(10);
    assert.equal(await store.trajectories.blobIndexed('101', hash), false, 'cleanup reached the blob check');
    assert.equal(await store.trajectories.blobIndexed('102', hash), false, 'the second index is still uncommitted');
    assert.deepEqual(store.trajectories.getBlob(hash), value);
  } finally {
    commit.resolve();
    await Promise.all([registering, removing]);
  }
  assert.equal(await store.trajectories.blobIndexed('102', hash), true);
  assert.deepEqual(store.trajectories.getBlob(hash), value);
});

test('a file is opened and closed with one write each; appending a record never writes the database', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-1');
  let first;
  const opened = await pgStatements(store, async () => { first = store.trajectories.append(scope, 'log', 'l1', { text: 'one' }); await store.trajectories.indexed(first); });
  assert.equal(opened.seen.length, 1, `opening inserts the entry (got: ${JSON.stringify(opened.seen)})`);
  const appended = await pgStatements(store, async () => {
    for (let i = 0; i < 20; i++) store.trajectories.append(scope, i % 2 ? 'tool_call' : 'tool_result', 'op' + i, { i, body: 'x'.repeat(100) });
    await store.trajectories.settle();
  });
  assert.deepEqual(appended.seen, [], 'appending writes only the file');
  // One statement closes the entry; the totals it adds to are written with the next batch.
  const closed = await pgStatements(store, async () => { store.trajectories.close(scope.key); await store.trajectories.settle(); });
  assert.equal(closed.seen.length, 1);
  const entry = await fileOf(store, first);
  assert.equal(entry.records, 21); assert.equal(entry.repository_id, '101'); assert.equal(entry.run_id, 'run-1');
  assert.equal(entry.bytes, statSync(join(directory, 'trajectories', entry.path)).size);
  assert.deepEqual(Object.keys(entry.counts).sort(), ['log', 'tool_call', 'tool_result']);
  assert.equal((await total(store, '101', 'files')).count, 1);
  assert.equal((await total(store, '101', 'records:tool_call')).count, 10);
  assert.equal(entry.path, '101/t/run-1.jsonl');
  assert.equal(statSync(join(directory, 'trajectories', entry.path)).mode & 0o777, 0o600);
  assert.equal(statSync(join(directory, 'trajectories', '101')).mode & 0o777, 0o700);
  // The lines form a hash chain anchored by the close.
  const lines = await store.trajectories.lines(entry.id);
  assert.deepEqual(lines.map(line => line.seq), Array.from({ length: 21 }, (_, i) => i + 1));
  assert.equal(lines[0].prev, null); assert.equal((await store.trajectories.read(first)).data.text, 'one');
  // A record after the close opens a continuation file instead of appending to the closed one.
  const later = store.trajectories.append(scope, 'log', 'late', {});
  await store.trajectories.indexed(later);
  assert.notEqual(later.split(':')[0], first.split(':')[0]); assert.equal((await fileOf(store, later)).path, '101/t/run-1.2.jsonl');
});

test('a modified or truncated file is reported when it is read', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-2'), refs = ['a', 'b', 'c'].map(id => store.trajectories.append(scope, 'tool_result', id, { output: 'value ' + id }));
  store.trajectories.close(scope.key); await store.trajectories.settle();
  const entry = await fileOf(store, refs[0]), file = join(directory, 'trajectories', entry.path), original = readFileSync(file);
  writeFileSync(file, original.toString().replace('value b', 'value B'));
  assert.equal((await store.trajectories.read(refs[0])).data.output, 'value a');
  await assert.rejects(store.trajectories.read(refs[1]), error => error instanceof TrajectoryError && error.code === 'trajectory_corrupt');
  await assert.rejects(store.trajectories.lines(entry.id), error => error.code === 'trajectory_corrupt');
  writeFileSync(file, original); truncateSync(file, original.length - 10);
  await assert.rejects(store.trajectories.read(refs[2]), error => error.code === 'trajectory_truncated');
  await assert.rejects(store.trajectories.lines(entry.id), error => error.code === 'trajectory_truncated');
  // Cutting off whole lines keeps every remaining line valid; the anchor recorded at close still catches it.
  writeFileSync(file, original.subarray(0, original.indexOf('\n') + 1));
  assert.equal((await store.trajectories.read(refs[0])).data.output, 'value a');
  await assert.rejects(store.trajectories.lines(entry.id), error => error.code === 'trajectory_truncated');
  // Readers turn it into an unavailable record instead of a wrong one.
  await assert.rejects(store.trajectories.read(refs[1]), error => error.code === 'trajectory_truncated');
});

// close() would close the open files as a clean shutdown does; closing the pool leaves the files open (the engine
// instance never took its lock, so the next process sees its open files as left behind).
const crash = store => store.pg.close();
async function workspaceFixture(t, path, responses) {
  const store = await openStore(path, key); t.after(() => { try { store.close(); } catch {} });
  if (!copyGet(store, "SELECT 1 FROM repositories WHERE id='101'")) await seedProject(store);
  const calls = [], manager = { async call(...args) { calls.push(args); return responses.shift() ?? { ok: true, result: { output: 'default' } }; } };
  const task = { id: 't', repository_id: '101', attempt: 1, generation: 1, workspace_id: 'w' };
  return { store, calls, task, manager };
}

test('a call repeated after a restart returns the recorded result from its file without running again', async t => {
  const { path } = database(t);
  let f = await workspaceFixture(t, path, [{ ok: true, result: { exit_code: 0, output: 'O'.repeat(5000), tree_sha: 'a'.repeat(40) } }]);
  const run = await beginRun(f.store, f.task, 'attempt', {}); f.task.trace_run_id = run.id;
  const workspace = new Workspace(f.store, f.manager, f.task, new Redactor(), async () => {}, () => {});
  const first = await workspace.call('tests', { type: 'workspace_command', command: 'npm test' });
  const id = operationId('t:1:tests'), row = copyGet(f.store, 'SELECT * FROM task_tools WHERE id=?', id);
  // The row keeps small fields and refs; the bodies are in the run's file.
  assert.ok(row.request_ref && row.result_ref && row.request_sha256);
  assert.equal(JSON.parse(row.result).tree_sha, 'a'.repeat(40)); assert.equal(JSON.parse(row.result).output, undefined);
  assert.equal(JSON.parse(row.request).request.command, 'npm test');
  assert.ok(row.result.length < 200 && row.request.length < 300);
  assert.equal(copyGet(f.store, "SELECT json_extract(request,'$.request.type') type FROM task_tools WHERE id=?", id).type, 'workspace_command');
  await crash(f.store);
  // A new process: the run was never ended (crash); its file is open in the database until the sealer closes it.
  f = await workspaceFixture(t, path, []);
  assert.equal((await f.store.pg.sql`SELECT closed_at FROM trajectory_files`)[0].closed_at, null);
  assert.equal(await f.store.trajectories.seal(), 1);
  assert.equal((await f.store.pg.sql`SELECT records FROM trajectory_files`)[0].records, 2);
  const again = await new Workspace(f.store, f.manager, f.task, new Redactor(), async () => {}, () => {}).call('tests', { type: 'workspace_command', command: 'npm test' });
  assert.deepEqual(again, first); assert.equal(f.calls.length, 0);
  // The same key with another request is still a conflict, named by field.
  await assert.rejects(new Workspace(f.store, f.manager, f.task, new Redactor(), async () => {}, () => {}).call('tests', { type: 'workspace_command', command: 'npm run other' }),
    error => error.code === 'tool_operation_conflict' && /command/.test(error.detail));
});

test('a crash between appending a result and committing its ref leaves no dangling reference', async t => {
  const { path } = database(t);
  let f = await workspaceFixture(t, path, [{ ok: true, result: { output: 'first run' } }]);
  const run = await beginRun(f.store, f.task, 'attempt', {}); f.task.trace_run_id = run.id;
  // The guard after the runner call fails as a process dying there would: the result line is written, the row is not.
  let guards = 0;
  const workspace = new Workspace(f.store, f.manager, f.task, new Redactor(), async () => { if (++guards === 2) throw new Error('process stopped'); }, () => {});
  await assert.rejects(workspace.call('step', { type: 'workspace_read', path: 'a.txt' }), /process stopped/);
  const id = operationId('t:1:step'), pending = copyGet(f.store, 'SELECT * FROM task_tools WHERE id=?', id);
  assert.equal(pending.state, 'pending'); assert.equal(pending.result_ref, null);
  await crash(f.store);
  f = await workspaceFixture(t, path, [{ ok: true, result: { output: 'second run' } }]);
  await f.store.trajectories.seal();
  // Every ref in the database resolves; the orphan result line is ignored and the call runs again.
  for (const row of copyAll(f.store, 'SELECT request_ref,result_ref FROM task_tools')) for (const ref of [row.request_ref, row.result_ref].filter(Boolean)) await f.store.trajectories.read(ref);
  const [file] = await f.store.pg.sql`SELECT * FROM trajectory_files`;
  assert.equal(file.records, 2, 'the request and the unreferenced result line');
  f.task.trace_run_id = (await beginRun(f.store, f.task, 'attempt', {})).id;
  const result = await new Workspace(f.store, f.manager, f.task, new Redactor(), async () => {}, () => {}).call('step', { type: 'workspace_read', path: 'a.txt' });
  assert.equal(result.output, 'second run'); assert.equal(f.calls.length, 1);
  assert.equal((await operationResult(f.store, 'task_tools', copyGet(f.store, 'SELECT * FROM task_tools WHERE id=?', id))).output, 'second run');
});

test('a recorded result whose file was altered stops the call instead of running it again', async t => {
  const { directory, path } = database(t), f = await workspaceFixture(t, path, [{ ok: true, result: { output: 'kept' } }]);
  f.task.trace_run_id = (await beginRun(f.store, f.task, 'attempt', {})).id;
  const workspace = new Workspace(f.store, f.manager, f.task, new Redactor(), async () => {}, () => {});
  await workspace.call('once', { type: 'workspace_read', path: 'a.txt' });
  const row = copyGet(f.store, 'SELECT * FROM task_tools'), file = join(directory, 'trajectories', (await fileOf(f.store, row.result_ref)).path);
  writeFileSync(file, readFileSync(file, 'utf8').replace('"kept"', '"KEPT"'));
  await assert.rejects(workspace.call('once', { type: 'workspace_read', path: 'a.txt' }), error => error.code === 'trajectory_unreadable');
  assert.equal(f.calls.length, 1);
});

// The same operation and log recorded the old way (payload in the row, copied into task_history by the triggers), the
// #436 way (payload in the run's file, refs in the row, their headers and refs copied into task_history) and the current
// way (the history row only names the call, #1459) read the same through every source.
async function recordBoth(t) {
  const stores = await Promise.all(['legacy', 'refs', 'files'].map(async mode => {
    const { path } = database(t), store = await openStore(path, key); t.after(() => store.close()); await seedProject(store);
    const run = await beginRun(store, { id: 't' }, 'execution', {}), scope = runScope('101', 't', run.id);
    const request = { operation_id: 'op', generation: 1, request: { type: 'workspace_command', command: 'npm test', token: 'ghp_SECRET123456789012345678901234567890', workspace_id: 'w' } };
    const result = { exit_code: 0, output: 'observed '.repeat(1500) };
    const record = async () => {
      if (mode === 'legacy') {
        await seed(store, "INSERT INTO task_tools(id,task_id,request,result,state) VALUES('op','t',?,NULL,'pending')", JSON.stringify(request));
        await seed(store, "UPDATE task_tools SET state='completed',result=? WHERE id='op'", JSON.stringify(result));
      } else {
        await seed(store, "INSERT INTO task_tools(id,task_id,request,result,state,request_ref,request_sha256) VALUES('op','t','{}',NULL,'pending',?,'h')", store.trajectories.append(scope, 'tool_call', 'op', request));
        await seed(store, "UPDATE task_tools SET state='completed',result='{}',result_ref=? WHERE id='op'", store.trajectories.append(scope, 'tool_result', 'op', result));
      }
    };
    await record();
    const log = JSON.stringify({ type: 'tool', name: 'run_command', attempt: 1, detail: 'd'.repeat(3000), result: { exit_code: 0 }, output: 'o'.repeat(4000) });
    if (mode === 'legacy') await seed(store, "INSERT INTO task_logs(id,task_id,content,created_at) VALUES('log','t',?,'now')", log);
    else await insertTaskLog(store, { id: 't', repository_id: '101', trace_run_id: run.id }, log, 'now', 'log');
    return { store, run, log };
  }));
  return { legacy: stores[0], refs: stores[1], files: stores[2] };
}

test('evidence references read the same content from a file as from the old columns', async t => {
  const { legacy, refs, files } = await recordBoth(t);
  for (const source of ['task_tools:op', 'task_logs:log']) assert.deepEqual(await traceSource(files.store, 't', source), await traceSource(legacy.store, 't', source));
  assert.match(JSON.stringify(await traceSource(files.store, 't', 'task_tools:op')), /ghp_SECRET123456789012345678901234567890/);
  // The operation history rows the triggers wrote only name the call and its state (#1459); read through task_history
  // they expand to the old snapshots, and to the ones the #436 rows (headers and refs) expand to.
  // #1266: task_logs are no longer duplicated into task_history as runtime_log, while traceSource('task_logs:<id>') still resolves them.
  const history = store => copyAll(store, "SELECT id,length(data) n,data FROM task_history WHERE type='operation' ORDER BY id");
  const old = history(legacy.store), copied = history(refs.store), current = history(files.store);
  assert.deepEqual(current.map(row => row.id), old.map(row => row.id));
  assert.deepEqual(current.map(row => JSON.parse(row.data)), [{ $operation: 'op', state: 'pending', result: false }, { $operation: 'op', state: 'completed', result: true }]);
  // Whole snapshots copied into the timeline (before #436) or their headers and refs (before #1459) do not reach
  // PostgreSQL: the import requires the last SQLite version's task_history_copies phase to have pointed them at their calls.
  assert.deepEqual(old.map(row => JSON.parse(row.data)), current.map(row => JSON.parse(row.data)));
  assert.deepEqual(copied.map(row => JSON.parse(row.data)), current.map(row => JSON.parse(row.data)));
  assert.equal(copyGet(files.store, "SELECT count(*) n FROM task_history WHERE type='runtime_log'").n, 0);
  for (const row of old) {
    assert.deepEqual(await traceSource(files.store, 't', 'task_history:' + row.id), await traceSource(legacy.store, 't', 'task_history:' + row.id));
    assert.deepEqual(await traceSource(files.store, 't', 'task_history:' + row.id), await traceSource(refs.store, 't', 'task_history:' + row.id));
  }
  // The console's event list shows the same: small snapshots inline, large ones by size.
  const events = async store => (await taskTrace(store, 't', new URL('http://local/api/tasks/t/events?include_data=1&type=operation'), 'events')).events
    .map(({ data, body_chars }) => ({ data, body_chars }));
  assert.deepEqual(await events(files.store), await events(legacy.store));
  assert.deepEqual(await events(files.store), await events(refs.store));
  // The large log's row keeps its header for queries and a ref for the whole text; a small log stays inline.
  const row = copyGet(files.store, "SELECT * FROM task_logs WHERE id='log'");
  assert.ok(row.content_ref); assert.equal(JSON.parse(row.content).name, 'run_command'); assert.equal(JSON.parse(row.content).detail.length, 3000);
  assert.equal(await logContent(files.store, row), files.log);
  await insertTaskLog(files.store, { id: 't', repository_id: '101', trace_run_id: files.run.id }, JSON.stringify({ type: 'phase', phase: 'prepare' }), 'now', 'small');
  assert.equal(copyGet(files.store, "SELECT content_ref FROM task_logs WHERE id='small'").content_ref, null);
  await endRun(files.store, files.run, 'succeeded'); await files.store.trajectories.settle();
  assert.ok((await files.store.pg.sql`SELECT closed_at FROM trajectory_files WHERE run_id=${files.run.id}`)[0].closed_at, 'ending the run closes its file');
});

test('model requests are written as the messages added since the previous request and read back whole', async t => {
  const { path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-m'), system = { role: 'system', content: 'S'.repeat(3000) };
  const bodies = [[system, { role: 'user', content: 'one' }], [system, { role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }, { role: 'user', content: 'three' }]];
  bodies.push([system, { role: 'user', content: 'compacted' }]);
  bodies.push([...bodies[2], { role: 'assistant', content: 'four' }]);
  const refs = bodies.map((messages, i) => store.trajectories.appendModelRequest(scope, 'm' + i, { model: 'fixture', messages, stream: true }));
  const lines = await Promise.all(refs.map(async ref => (await store.trajectories.read(ref)).data));
  assert.equal(lines[0].previous, undefined); assert.equal(lines[1].from, 2); assert.equal(lines[1].body.messages.length, 2);
  assert.equal(lines[2].previous, undefined, 'a changed prefix writes the whole request');
  assert.equal(lines[3].body.messages.length, 1);
  assert.ok(Number(refs[1].split(':')[2]) < 600, 'the delta does not repeat the system prompt');
  for (const [i, ref] of refs.entries()) assert.deepEqual(await store.trajectories.readModelRequest(ref), { model: 'fixture', messages: bodies[i], stream: true });
  const row = { request_ref: refs[1], response_ref: store.trajectories.append(scope, 'model_response', 'm1', { choices: [{ message: { content: 'ok' } }] }) };
  assert.equal(await modelSnapshot(store, row, 'request'), traceSnapshot({ model: 'fixture', messages: bodies[1], stream: true }));
  assert.equal(await modelSnapshot(store, row, 'response'), traceSnapshot({ choices: [{ message: { content: 'ok' } }] }));
});

test('internal logs and model deltas preserve unregistered examples exactly', async t => {
  const { path } = database(t), store = await openStore(path, key); t.after(() => store.close()); await seedProject(store);
  const task = { id: 't', repository_id: '101', trace_run_id: 'run-r' }, scope = runScope('101','t','run-r');
  const sample = 'token = "my_custom_identifier_12345"\\nfixture: ghp_' + 'a'.repeat(30);
  for (const [id, output] of [['small', sample], ['large', 'x'.repeat(3000) + sample]]) {
    const text = JSON.stringify({type:'tool',output});
    await insertTaskLog(store, task, text, 'now', id);
    const row = copyGet(store, 'SELECT * FROM task_logs WHERE id=?', id);
    assert.equal(await logContent(store,row),text); assert.equal(!!row.content_ref,id === 'large');
  }
  const secret = 'registered-for-this-deployment';
  await seed(store, 'UPDATE accounts SET credentials=?',store.secrets.seal({token:secret},'account:a'));
  const first = { role:'user',content:sample }, second = { role:'assistant',content:sample+' '+secret };
  const expected = {...second, content:sample+' [REDACTED]'};
  await insertTaskLog(store,task,'before '+secret+' after','now','registered');
  assert.equal(await logContent(store,copyGet(store, "SELECT * FROM task_logs WHERE id='registered'")),'before [REDACTED] after');
  store.trajectories.appendModelRequest(scope,'one',{messages:[first]});
  const ref = store.trajectories.appendModelRequest(scope,'two',{messages:[first,second]});
  assert.equal((await store.trajectories.read(ref)).data.from,1);
  assert.deepEqual((await store.trajectories.readModelRequest(ref)).messages,[first,expected]);
  assert.deepEqual((await store.trajectories.read(store.trajectories.appendModelResponse(scope,'two',second))).data,expected);
});

test('the sealer closes files a stopped process left open and drops an incomplete last line', async t => {
  const { directory, path } = database(t);
  let store = await openStore(path, key);
  const scope = runScope('101', 't', 'run-s'), ref = store.trajectories.append(scope, 'event', 'e1', { ok: true });
  store.trajectories.append(scope, 'event', 'e2', { ok: true });
  await store.trajectories.indexed(ref);
  const file = join(directory, 'trajectories', (await fileOf(store, ref)).path);
  appendFileSync(file, '{"seq":3,"at":"');
  crash(store);
  store = await openStore(path, key); t.after(() => store.close());
  assert.equal(await store.trajectories.seal(), 1);
  const entry = await fileOf(store, ref);
  assert.equal(entry.records, 2); assert.equal(entry.bytes, statSync(file).size); assert.ok(entry.closed_at);
  assert.equal((await store.trajectories.lines(entry.id)).length, 2);
  assert.equal(await store.trajectories.seal(), 0);
});

test('removing a project deletes its trajectory files, entries and totals', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-r'); store.trajectories.append(scope, 'log', 'l', {}); store.trajectories.close(scope.key);
  store.trajectories.append(runScope('102', 'u', 'run-o'), 'log', 'l', {});
  await store.trajectories.remove({ repository_id: '101' });
  assert.equal(await fileCount(store, 'repository_id', '101'), 0);
  assert.equal(await usageRows(store, '101'), 0, 'no totals of the removed project are left');
  assert.throws(() => statSync(join(directory, 'trajectories', '101')));
  assert.equal(await fileCount(store, 'repository_id', '102'), 1);
});

test('a history clean removes the files of a conversation\'s older turns, the tool results from before the cutoff, and keeps what a ledger row still names', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const turn = id => store.trajectories.scopeOf({ id, repository_id: '101', conversation_id: 'chat' });
  const write = async id => {
    const scope = turn(id), ref = store.trajectories.append(scope, 'log', 'l', { text: id });
    store.trajectories.close(scope.key); await store.trajectories.settle();
    return { ref, file: join(directory, 'trajectories', (await fileOf(store, ref)).path) };
  };
  const erased = await write('old-1'), named = await write('old-2'), kept = await write('new-1');
  const results = store.trajectories.results, cutoff = new Date('2026-06-01T00:00:00Z');
  const oldResult = await results.saveText('role-a', turn('old-1'), 'old', 'old output'), newResult = await results.saveText('role-a', turn('new-1'), 'new', 'new output');
  await store.pg.sql`UPDATE tool_result_files SET created_at = '2026-01-01T00:00:00Z' WHERE file = ${oldResult.file.slice(7)}`;
  // A request that committed its reference after the rows were erased still names its file: that file stays.
  await store.pg.sql`INSERT INTO model_requests(id,request_id,model_id,model_name,requested_at,state,conversation_id,request_ref)
    VALUES('r','r','m','fixture',now(),'succeeded','chat',${named.ref})`;
  const before = await total(store, '101', 'files');
  assert.deepEqual(await store.trajectories.removeBefore({ conversation_id: 'chat', before: cutoff, turns: ['old-1', 'old-2'] }), []);
  assert.equal(existsSync(erased.file), false); assert.equal(await fileCount(store, 'id', erased.ref.split(':')[0]), 0);
  assert.equal(existsSync(named.file), true); assert.equal(await fileCount(store, 'id', named.ref.split(':')[0]), 1);
  assert.equal(existsSync(kept.file), true); assert.equal(await fileCount(store, 'id', kept.ref.split(':')[0]), 1);
  assert.equal((await total(store, '101', 'files')).count, before.count - 1, 'the erased turn left the totals');
  assert.equal(existsSync(results.path(oldResult.file.slice(7), 'role-a')), false);
  assert.equal((await results.read('role-a', oldResult.file)).error, 'tool_result_not_found');
  assert.equal((await results.read('role-a', newResult.file)).content, 'new output');
});

test('a cleanup whose file cannot be removed still deletes the entry, and an entry whose file is gone is swept', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  // Rows are committed before the files go, so a file this process cannot remove cannot keep its entry alive.
  const scope = runScope('101', 't', 'run-x'); const ref = store.trajectories.append(scope, 'log', 'l', { text: 'x' });
  store.trajectories.close(scope.key);
  await store.trajectories.settle();
  const entry = await fileOf(store, ref), file = join(directory, 'trajectories', entry.path);
  rmSync(file); mkdirSync(file); writeFileSync(join(file, 'left'), 'x');
  await store.trajectories.remove({ repository_id: '101' });
  assert.equal(await fileCount(store, 'repository_id', '101'), 0, 'the entry is gone even though its path was a directory');
  assert.equal(await usageRows(store, '101'), 0, 'its totals are gone too');
  // The opposite order of a crash, a file removed behind the store's back, is swept: the entry goes and the totals are
  // taken back, while another project's entries stay.
  const kept = store.trajectories.append(runScope('102', 'u', 'run-k'), 'log', 'l', { text: 'y' });
  store.trajectories.close(runScope('102', 'u', 'run-k').key);
  const lostScope = runScope('103', 'v', 'run-l'), lost = store.trajectories.append(lostScope, 'log', 'l', { text: 'z' });
  store.trajectories.close(lostScope.key); await store.trajectories.settle();
  rmSync(join(directory, 'trajectories', (await fileOf(store, lost)).path));
  assert.equal(await store.trajectories.sweepOrphans(), 1);
  assert.equal(await fileCount(store, 'id', lost.split(':')[0]), 0, 'the orphaned entry is deleted');
  assert.equal((await total(store, '103', 'files')).count, 0, 'its totals are taken back');
  assert.equal(await fileCount(store, 'id', kept.split(':')[0]), 1, 'other entries are untouched');
  assert.equal(await store.trajectories.sweepOrphans(), 0, 'a second pass finds nothing');
});

test('the orphan sweep leaves the entries retention expired on purpose, and their totals', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-e'), ref = store.trajectories.append(scope, 'log', 'l', { text: 'kept' });
  store.trajectories.close(scope.key); await store.trajectories.settle();
  const entry = await fileOf(store, ref);
  const reader = await openStore(path, key); t.after(() => reader.close());
  assert.equal((await reader.trajectories.read(ref)).data.text, 'kept');
  // Retention marks an ended task's entry expired and then removes its file on purpose (#671); the entry stays, and a
  // ref of it reads as expired instead of running the work again.
  assert.equal((await store.trajectories.expire([entry])).length, 1);
  await store.trajectories.deleted({ id: entry.id, path: entry.path });
  const expired = await total(store, '101', 'expired');
  assert.deepEqual(expired, { count: 1, bytes: entry.bytes });
  assert.equal(existsSync(join(directory, 'trajectories', entry.path)), false, 'the file is gone by choice, not behind the store');
  assert.equal(await store.trajectories.sweepOrphans(), 0, 'an expired entry has no file on purpose, so it is not an orphan');
  assert.ok((await fileOf(store, entry.id)).expired_at, 'its entry stays: a ref of it reads as expired');
  await assert.rejects(store.trajectories.read(ref), error => error.code === 'trajectory_expired');
  await assert.rejects(reader.trajectories.read(ref), error => error.code === 'trajectory_expired');
  assert.deepEqual(await total(store, '101', 'expired'), expired, 'its expired totals are not taken back a second time');
});

test('removing a project removes the conversation turn files under conversations/', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-v'); store.trajectories.append(scope, 'log', 'l', {}); store.trajectories.close(scope.key);
  const turn = store.trajectories.scopeOf({ id: 'turn-1', conversation_id: 'c1', repository_id: '101' });
  store.trajectories.append(turn, 'log', 'l', { text: 'hello' }); store.trajectories.close(turn.key);
  const conversation = join(directory, 'trajectories', 'conversations', 'c1');
  assert.ok(existsSync(join(conversation, 'turn-1.jsonl')), 'a conversation turn is written under conversations/<conversation>/');
  await store.trajectories.remove({ repository_id: '101' });
  assert.equal(await fileCount(store, 'repository_id', '101'), 0);
  assert.throws(() => statSync(join(directory, 'trajectories', '101')));
  assert.equal(existsSync(conversation), false, 'the project deletion takes its conversation turn files with it');
});

test('a project deletion keeps the conversation turns of the projects that still share the conversation', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  // One chat can hold a grant per project, so one conversation directory holds the turns of several projects (#787).
  const mine = store.trajectories.scopeOf({ id: 'turn-a', conversation_id: 'chat-1', repository_id: '101' });
  const theirs = store.trajectories.scopeOf({ id: 'turn-b', conversation_id: 'chat-1', repository_id: '102' });
  store.trajectories.append(mine, 'log', 'l', { text: 'a' }); store.trajectories.close(mine.key);
  store.trajectories.append(theirs, 'log', 'l', { text: 'b' }); store.trajectories.close(theirs.key);
  const conversation = join(directory, 'trajectories', 'conversations', 'chat-1');
  assert.ok(existsSync(join(conversation, 'turn-a.jsonl')) && existsSync(join(conversation, 'turn-b.jsonl')), 'both projects write into the same conversation directory');
  await store.trajectories.remove({ repository_id: '101' });
  assert.equal(await fileCount(store, 'repository_id', '101'), 0);
  assert.equal(existsSync(join(conversation, 'turn-a.jsonl')), false, 'the deleted project takes its own turn file');
  assert.ok(existsSync(join(conversation, 'turn-b.jsonl')), "another project's turn file stays");
  assert.equal(await fileCount(store, 'repository_id', '102'), 1, 'and so does its entry');
  assert.equal(await store.trajectories.sweepOrphans(), 0, 'so the sweep has nothing to collect');
  assert.equal(await fileCount(store, 'repository_id', '102'), 1, 'and the entry survives the sweep');
});

test('a failure before the entries are deleted still lets the cleanup delete them', async t => {
  const { path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-f'); store.trajectories.append(scope, 'log', 'l', {}); store.trajectories.close(scope.key);
  const failures = [];
  store.trajectories.onCleanupFailure = (where, error) => failures.push([where.repository_id ?? where.conversation_id, error.message]);
  // #787's first failure injection: the tool-result rows cannot be removed, which happens before the entry rows.
  store.trajectories.results.remove = async () => { throw new Error('results locked'); };
  await store.trajectories.remove({ repository_id: '101' });
  assert.equal(await fileCount(store, 'repository_id', '101'), 0, 'the entries are deleted although the results removal failed');
  assert.deepEqual(failures.map(failure => failure[0]), ['101'], 'the failure is recorded through the cleanup hook');
});

test('the orphan sweep leaves an entry whose file cannot be inspected', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-u'), ref = store.trajectories.append(scope, 'log', 'l', {});
  store.trajectories.close(scope.key); await store.trajectories.settle();
  const entry = await fileOf(store, ref), parent = join(directory, 'trajectories', '101', 't');
  chmodSync(parent, 0o000);
  try {
    assert.equal(await store.trajectories.sweepOrphans(), 0, 'a file the sweep cannot inspect is not a missing file');
    assert.equal(await fileCount(store, 'id', entry.id), 1, 'so its entry stays');
  } finally { chmodSync(parent, 0o700); }
});

test('the orphan sweep does nothing while the trajectories root is not there', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-m'); store.trajectories.append(scope, 'log', 'l', {}); store.trajectories.close(scope.key);
  await store.trajectories.settle();
  rmSync(join(directory, 'trajectories'), { recursive: true, force: true });
  assert.equal(await store.trajectories.sweepOrphans(), 0, 'an absent root is not an empty one');
  assert.equal(await fileCount(store, 'repository_id', '101'), 1, 'its entries stay');
});

test('the orphan sweep does nothing while the root is empty but entries exist', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const scope = runScope('101', 't', 'run-e1'); store.trajectories.append(scope, 'log', 'l', {}); store.trajectories.close(scope.key);
  // A restore can bring the database without the file tree, and the constructor recreates the root, so an empty root
  // next to live entries is a store that lost its files, not a store whose files were all deleted on purpose (#803).
  const root = join(directory, 'trajectories');
  await store.trajectories.settle();
  rmSync(root, { recursive: true, force: true }); mkdirSync(root);
  assert.equal(await store.trajectories.sweepOrphans(), 0, 'an empty root is not an empty store');
  assert.equal(await fileCount(store, 'repository_id', '101'), 1, 'its entries stay');
});

test('the orphan sweep paginates asynchronously, yields between batches, deduplicates overlapping calls, and stops cleanly', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const refs = [];
  for (let i = 0; i < 15; i++) {
    const scope = runScope(i % 2 === 0 ? '101' : '102', 't', `run-${i}`);
    const ref = store.trajectories.append(scope, 'log', 'l', { i });
    store.trajectories.close(scope.key);
    refs.push(ref);
  }
  await store.trajectories.settle();
  // Delete 6 files spread across batches and keep 9 intact.
  const removedIds = new Set();
  for (const idx of [0, 3, 5, 8, 11, 14]) {
    const entry = await fileOf(store, refs[idx]);
    removedIds.add(entry.id);
    rmSync(join(directory, 'trajectories', entry.path));
  }
  // The cursor pagination reaches its page through the primary key.
  assert.match(await pgPlan(store, 'SELECT id, path FROM trajectory_files WHERE id > $1 AND expired_at IS NULL AND deleted_at IS NULL ORDER BY id LIMIT $2'), /trajectory_files_pkey/);

  // Track event-loop turns while the batched sweep runs and verify overlapping calls coalesce via re-entrancy guard.
  let turns = 0;
  let running = true;
  const tick = () => { if (!running) return; turns++; setImmediate(tick); };
  setImmediate(tick);
  const first = store.trajectories.sweepOrphans({ batchSize: 4, concurrency: 2 });
  const overlapping = store.trajectories.sweepOrphans({ batchSize: 4, concurrency: 2 });
  assert.equal(overlapping, first, 'concurrent sweepOrphans calls reuse the in-flight pass');
  const [sweptA, sweptB] = await Promise.all([first, overlapping]);
  running = false;
  assert.equal(sweptA, 6);
  assert.equal(sweptB, 6);
  assert.ok(turns >= 2, `expected event loop to receive turns between batches, got ${turns}`);
  assert.equal((await store.pg.sql`SELECT count(*)::int AS n FROM trajectory_files`)[0].n, 9);
  for (const id of removedIds) assert.equal(await fileCount(store, 'id', id), 0);
  const kept101 = await fileCount(store, 'repository_id', '101'), kept102 = await fileCount(store, 'repository_id', '102');
  assert.equal((await total(store, '101', 'files')).count, kept101);
  assert.equal((await total(store, '102', 'files')).count, kept102);

  // An entry expired & deleted concurrently mid-sweep must not be deleted or double-subtracted.
  const expScope = runScope('103', 't', 'run-concurrent-exp');
  const expRef = store.trajectories.append(expScope, 'log', 'l', { x: 1 });
  store.trajectories.close(expScope.key);
  await store.trajectories.settle();
  const expEntry = await fileOf(store, expRef);
  const sweepPromise = store.trajectories.sweepOrphans({ batchSize: 1, concurrency: 1 });
  await store.trajectories.expire([expEntry]);
  await store.trajectories.deleted({ id: expEntry.id, path: expEntry.path });
  assert.equal(await sweepPromise, 0);
  assert.ok((await fileOf(store, expEntry.id))?.expired_at, 'concurrently expired entry survives');
  assert.equal((await total(store, '103', 'expired')).count, 1);

  // stopSweep() stops an in-flight sweep cleanly without throwing when the store closes immediately afterwards.
  const stopPromise = store.trajectories.sweepOrphans({ batchSize: 1, concurrency: 1 });
  await store.trajectories.stopSweep();
  assert.equal(typeof await stopPromise, 'number');
  assert.equal(await store.trajectories.sweepOrphans(), 0, 'after stopSweep, further sweeps return 0');
});

test('trajectory lookups use their indexes', async t => {
  const store = await openStore(':memory:', key); t.after(() => store.close());
  assert.match(await pgPlan(store, 'SELECT * FROM trajectory_files WHERE closed_at IS NULL ORDER BY created_at, id'), /trajectory_files_open/);
  assert.match(await pgPlan(store, 'SELECT * FROM trajectory_files WHERE repository_id = $1'), /trajectory_files_repository/);
  assert.match(await pgPlan(store, 'SELECT * FROM trajectory_files WHERE conversation_id = $1'), /trajectory_files_conversation/);
  assert.match(await pgPlan(store, 'SELECT path, expired_at FROM trajectory_files WHERE id = $1'), /trajectory_files_pkey/);
  assert.match(await pgPlan(store, `SELECT * FROM trajectory_files WHERE repository_id = $1 AND expired_at IS NULL AND closed_at IS NOT NULL AND conversation_id IS NULL
    AND closed_at < $2 ORDER BY closed_at, id LIMIT 50`), /trajectory_files_expiry/);
  assert.match(await pgPlan(store, 'SELECT id, path FROM trajectory_files WHERE expired_at IS NOT NULL AND deleted_at IS NULL ORDER BY expired_at LIMIT 1000'), /trajectory_files_removal/);
});

test('large task file lists are stored once as blobs and read back through their references', async t => {
  const { directory, path } = database(t), store = await openStore(path, key); t.after(() => store.close());
  const files = Array.from({ length: 200 }, (_, i) => ({ path: `src/file-${i}.ts`, sha: String(i).padStart(40, '0'), mode: '100644' }));
  const input = { request: 'keep', files: [{ filename: 'small.ts', patch: '+x' }], snapshot_files: files, skipped_files: [] };
  const text = await storedInput(store, input, '101'), stored = JSON.parse(text);
  assert.deepEqual(stored.files, input.files, 'small values stay inline'); assert.equal(stored.request, 'keep');
  assert.match(stored.snapshot_files.$blob, /^[a-f0-9]{64}$/); assert.ok(text.length < 400);
  assert.deepEqual(blobValue(store, stored.snapshot_files), files); assert.deepEqual(blobValue(store, input.files), input.files);
  const file = join(directory, 'blobs', 'sha256', stored.snapshot_files.$blob.slice(0, 2), stored.snapshot_files.$blob);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  // The same value again, from this or another project, is not written twice; each project counts it.
  await storedInput(store, input, '101'); await storedInput(store, input, '102');
  assert.equal(await store.trajectories.blobIndexed('101', stored.snapshot_files.$blob), true);
  assert.equal((await total(store, '101', 'blobs')).count, 1);
  assert.equal((await total(store, '102', 'blobs')).count, 1);
  // Removing one project keeps the file the other still holds; removing the last removes it.
  await store.trajectories.remove({ repository_id: '101' }); assert.deepEqual(blobValue(store, stored.snapshot_files), files);
  await store.trajectories.remove({ repository_id: '102' }); assert.throws(() => blobValue(store, stored.snapshot_files), error => error.code === 'trajectory_truncated');
  // A changed blob is reported.
  const again = JSON.parse(await storedInput(store, input, '103')).snapshot_files.$blob;
  writeFileSync(file, readFileSync(file, 'utf8').replace('file-1', 'file-X'));
  assert.equal(again, stored.snapshot_files.$blob); assert.throws(() => blobValue(store, stored.snapshot_files), error => error.code === 'trajectory_corrupt');
});

test('#1266 runner polls add no task_tools or task_history rows; effectful operations, publication and task_logs remain readable', async t => {
  const { piAdapter } = await import('../../../../dist/agent/pi.js');
  const { path } = database(t), store = await openStore(path, key); t.after(() => store.close()); await seedProject(store);
  const run = await beginRun(store, { id: 't' }, 'execution', {});
  const task = { id: 't', repository_id: '101', attempt: 1, generation: 1, workspace_id: 'a'.repeat(48), trace_run_id: run.id };

  let polls = 0;
  const manager = {
    async call(_method, _path, input) {
      const type = input.request.type;
      if (type === 'workspace_agent_runtime') return { ok: true, result: { agent: 'pi', version: '1.4.0', package: '@mariozechner/pi-coding-agent', node: process.version } };
      if (type === 'workspace_agent_poll') {
        polls++;
        return { ok: true, result: polls < 6 ? { state: 'running', offset: polls, events: [] } : { state: 'completed', offset: polls, events: [], result: { summary: 'done' } } };
      }
      if (type === 'workspace_command') return { ok: true, result: { exit_code: 0, output: 'ok' } };
      if (type === 'workspace_write') return { ok: true, result: { written: true } };
      if (type === 'workspace_checkout') return { ok: true, result: { tree_sha: 'b'.repeat(40), files: [] } };
      return { ok: true, result: { started: true, written: true } };
    },
  };
  const workspace = new Workspace(store, manager, task, new Redactor(), async () => {}, () => {});

  // 1) Pi run with multiple polls + runtime probe produces zero poll/runtime rows in task_tools or task_history.
  const adapter = piAdapter({
    store,
    taskId: 't',
    task: copyGet(store, "SELECT * FROM tasks WHERE id='t'"),
    workspace,
    redactor: new Redactor(),
    guard: async () => {},
    config: { prompt: 'hello', tools: [] },
    runtime: { version: '1.4.0', report: () => {} },
    offered: () => true,
    complete: state => state.result,
  });
  const outcome = await adapter({
    request: async () => { throw new Error('unused'); },
    model: { id: 'm', model: 'm', url: 'http://127.0.0.1:9/v1', key: 'k' },
  });
  assert.deepEqual(outcome, { summary: 'done' });
  assert.equal(polls, 6);
  const pollToolRows = copyAll(store, "SELECT id,request FROM task_tools WHERE task_id='t' AND json_extract(request,'$.request.type') IN ('workspace_agent_poll','workspace_agent_runtime')");
  assert.equal(pollToolRows.length, 0, 'polls and runtime probes must not create task_tools rows');
  const pollHistoryRows = copyAll(store, "SELECT h.id FROM task_history h JOIN task_tools o ON h.source_ref='task_tools:'||o.id WHERE h.task_id='t' AND h.type='operation' AND json_extract(o.request,'$.request.type')='workspace_agent_poll'");
  assert.equal(pollHistoryRows.length, 0, 'polls must not create task_history operation rows');

  // 2) Defense-in-depth: even a direct task_tools insert/update for poll/liveness types adds zero task_history rows.
  const histBeforeDirect = copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='operation'").n;
  for (const pollType of ['workspace_agent_poll', 'workspace_harness_poll', 'workspace_agent_live', 'workspace_agent_runtime']) {
    await seed(store, "INSERT INTO task_tools(id,task_id,request,result,state) VALUES(?,'t',?,NULL,'pending')", 'direct-' + pollType, JSON.stringify({ request: { type: pollType } }));
    await seed(store, "UPDATE task_tools SET state='completed',result='{}' WHERE id=?", 'direct-' + pollType);
  }
  assert.equal(copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='operation'").n, histBeforeDirect);

  // 3) Effectful operations (command, write, checkout) and github_effects publication still record their states.
  await workspace.call('cmd-1', { type: 'workspace_command', command: 'echo hi' });
  await workspace.call('write-1', { type: 'workspace_write', path: 'a.txt', base64: Buffer.from('x').toString('base64'), offset: 0, final: true });
  await workspace.call('checkout-1', { type: 'workspace_checkout', sha: 'a'.repeat(40) });
  await seed(store, "INSERT INTO github_effects(id,task_id,kind,state,request,response,marker) VALUES('pub-1','t','comment','pending','{\"body\":\"hi\"}',NULL,'m1')");
  await seed(store, "UPDATE github_effects SET state='completed',response='{\"id\":1}' WHERE id='pub-1'");

  const opHistory = copyAll(store, "SELECT source_ref,json_extract(data,'$.state') AS state FROM task_history WHERE task_id='t' AND type='operation'");
  for (const keyName of ['cmd-1', 'write-1', 'checkout-1']) {
    const id = operationId(`t:1:${keyName}`);
    const states = opHistory.filter(r => r.source_ref === 'task_tools:' + id).map(r => r.state);
    assert.deepEqual(states, ['pending', 'completed'], `${keyName} must record pending and completed snapshots`);
  }
  const pubStates = copyAll(store, "SELECT json_extract(data,'$.data.state') AS state FROM task_history WHERE task_id='t' AND type='publication' AND source_ref='github_effects:pub-1'").map(r => r.state);
  assert.deepEqual(pubStates, ['pending', 'completed']);

  // 4) task_logs writes no duplicate runtime_log row into task_history, yet traceSource('task_logs:<id>') still resolves both inline and trajectory-backed logs.
  await insertTaskLog(store, task, JSON.stringify({ type: 'phase', phase: 'model', detail: 'inline log' }), 'now', 'log-inline');
  await insertTaskLog(store, task, JSON.stringify({ type: 'tool', name: 'run_command', output: 'z'.repeat(3000) }), 'now', 'log-large');
  assert.equal(copyGet(store, "SELECT count(*) n FROM task_history WHERE task_id='t' AND type='runtime_log'").n, 0, 'task_logs must not duplicate into task_history');
  assert.equal((await traceSource(store, 't', 'task_logs:log-inline')).data.detail, 'inline log');
  assert.equal((await traceSource(store, 't', 'task_logs:log-large')).data.output, 'z'.repeat(3000));
});

test('usage reaches the storage page every ten seconds; a killed process loses only the unflushed changes', { timeout: 30_000 }, async t => {
  const { directory, path } = database(t);
  await (await openStore(path, key)).closeAsync();
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { mock } from 'node:test';
    import { setTimeout as delay } from 'node:timers/promises';
    const { Store } = await import(${JSON.stringify(new URL('../../../../dist/storage/database.js', import.meta.url).href)});
    const { Database } = await import(${JSON.stringify(new URL('../../../../dist/db/database.js', import.meta.url).href)});
    const { runScope } = await import(${JSON.stringify(new URL('../../../../dist/storage/trajectories.js', import.meta.url).href)});
    const { StorageReport } = await import(${JSON.stringify(new URL('../../../../dist/app/storage.js', import.meta.url).href)});
    mock.timers.enable({ apis: ['setInterval'] });
    const database = new Database({ url: process.env.STORE_URL, applicationName: 'usage-crash', max: 4, log: () => {} });
    const store = await Store.open(process.env.STORE_PATH, Buffer.from(process.env.STORE_KEY, 'hex'), { database });
    const report = new StorageReport(store);
    const files = async () => (await report.view({ id: 'admin', role: 'super_admin', repositories: [] })).projects.find(row => row.repository_id === '101')?.files.count ?? 0;
    const write = (run, close) => { const scope = runScope('101', 't', run); store.trajectories.append(scope, 'log', 'l', { run }); if (close) store.trajectories.close(scope.key); };
    write('written', true); await store.trajectories.settle();
    mock.timers.tick(9_999);
    assert.equal(await files(), 0);
    mock.timers.tick(1);
    for (let attempt = 0; attempt < 100 && await files() !== 1; attempt++) await delay(20);
    assert.equal(await files(), 1);
    write('lost', true); write('open', false); await store.trajectories.settle();
    mock.timers.tick(9_999);
    assert.equal(await files(), 1);
    process.send('ready');
    process.on('message', () => {});
  `], { env: { ...process.env, STORE_URL: storeDatabaseUrl(path), STORE_PATH: path, STORE_KEY: key.toString('hex') }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  const exited = once(child, 'exit');
  const [ready] = await Promise.race([once(child, 'message'), exited]);
  assert.equal(ready, 'ready');
  child.kill('SIGKILL'); await exited;

  const store = await openStore(path, key); t.after(() => store.close());
  assert.deepEqual(await total(store, '101', 'files'), { count: 1, bytes: statSync(join(directory, 'trajectories', '101/t/written.jsonl')).size }, 'only the written batch counts');
  // The file the killed process left open is closed and counted once, by the first sealer only.
  assert.equal(await store.trajectories.seal(), 1);
  assert.equal(await store.trajectories.seal(), 0);
  const counted = await total(store, '101', 'files');
  assert.deepEqual(counted, { count: 2, bytes: ['written', 'open'].reduce((sum, run) => sum + statSync(join(directory, 'trajectories', `101/t/${run}.jsonl`)).size, 0) });
  // Further writes add only what changed since.
  await store.trajectories.usage.flush();
  const view = await new StorageReport(store).view({ id: 'admin', role: 'super_admin', repositories: [] });
  assert.deepEqual(view.projects.find(row => row.repository_id === '101').files, counted);
});

test('a usage batch retried after its answer was lost is added once', async t => {
  const store = await openStore(':memory:', key); t.after(() => store.close());
  const rows = [{ repository_id: '101', kind: 'files', count: 2, bytes: 50 }];
  assert.equal(await addUsage(store.pg, 'batch-1', rows), true);
  assert.equal(await addUsage(store.pg, 'batch-1', rows), false, 'the same batch id is applied once');
  assert.deepEqual(await total(store, '101', 'files'), { count: 2, bytes: 50 });
});

test('resolveTrajectoryOrphanSweepMs defaults to 60 minutes and honors BOT_TRAJECTORY_ORPHAN_SWEEP_MS', () => {
  assert.equal(DEFAULT_TRAJECTORY_ORPHAN_SWEEP_MS, 60 * 60_000);
  assert.equal(MIN_TRAJECTORY_ORPHAN_SWEEP_MS, 60_000);
  assert.equal(resolveTrajectoryOrphanSweepMs({}), 3_600_000);
  assert.equal(resolveTrajectoryOrphanSweepMs({ BOT_TRAJECTORY_ORPHAN_SWEEP_MS: '' }), 3_600_000);
  assert.equal(resolveTrajectoryOrphanSweepMs({ BOT_TRAJECTORY_ORPHAN_SWEEP_MS: '   ' }), 3_600_000);
  assert.equal(resolveTrajectoryOrphanSweepMs({ BOT_TRAJECTORY_ORPHAN_SWEEP_MS: '0' }), 0);
  assert.equal(resolveTrajectoryOrphanSweepMs({ BOT_TRAJECTORY_ORPHAN_SWEEP_MS: '60000' }), 60_000);
  assert.equal(resolveTrajectoryOrphanSweepMs({ BOT_TRAJECTORY_ORPHAN_SWEEP_MS: ' 900000 ' }), 900_000);
  for (const bad of ['-1', '1000', '59999', '1.5', 'abc', '99999999999999999999']) {
    assert.throws(
      () => resolveTrajectoryOrphanSweepMs({ BOT_TRAJECTORY_ORPHAN_SWEEP_MS: bad }),
      /BOT_TRAJECTORY_ORPHAN_SWEEP_MS/,
      `expected invalid value ${bad} to throw`,
    );
  }
});
