import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { managerFixture } from '../../../fixtures/project-manager-fixture.mjs';
import { once } from 'node:events';
import { TrajectoryExpiry, Trajectories } from '../../../../manager/trajectories.mjs';
import { createManagerServer } from '../../../../manager/server.mjs';
import { ManagerClient } from '../../../../dist/projects/service.js';

const id = () => randomBytes(24).toString('hex'), workspace = 'a'.repeat(48);
const call = (generation, request, operation = id()) => ({ operation_id: operation, generation, request: { workspace_id: workspace, ...request } });
async function ready(f) { const project = await f.projects.register('101'); return project.generation; }
const one = async query => (await query)[0];

test('a runner call is recorded in the project file and replayed from it after a restart', async t => {
  const f = await managerFixture(t), generation = await ready(f);
  const output = 'O'.repeat(20000);
  f.docker.runner = async () => ({ ok: true, result: { exit_code: 0, output } });
  const input = call(generation, { type: 'workspace_command', command: 'npm test' });
  const result = await f.projects.operate('101', 'execute', input);
  const row = await one(f.db.sql`SELECT * FROM operations WHERE id = ${input.operation_id}`);
  assert.ok(row.input_ref && row.result_ref && row.input_sha256); assert.equal(row.state, 'completed');
  assert.deepEqual(row.input, { operation_id: input.operation_id, generation, request: { type: 'workspace_command', workspace_id: workspace } });
  const entry = await one(f.db.sql`SELECT * FROM trajectory_files WHERE id = ${row.input_ref.split(':')[0]}`);
  assert.equal(entry.path, `101/${workspace}.jsonl`); assert.equal(entry.repository_id, '101');
  assert.equal(statSync(join(f.root, 'trajectories', entry.path)).mode & 0o777, 0o600);
  // A restart without a clean shutdown: the repeated call returns the recorded result without running again.
  f.restart(); await f.projects.trajectories.seal();
  let ran = 0; f.docker.runner = async () => { ran++; return { ok: true, result: {} }; };
  assert.deepEqual(await f.projects.operate('101', 'execute', input), result); assert.equal(ran, 0);
  await assert.rejects(f.projects.operate('101', 'execute', { ...input, request: { ...input.request, command: 'other' } }), /operation_id_conflict/);
  // A recorded result that fails its hash is refused, not run again.
  const file = join(f.root, 'trajectories', entry.path);
  writeFileSync(file, readFileSync(file, 'utf8').replace('"exit_code":0', '"exit_code":9'));
  await assert.rejects(f.projects.operate('101', 'execute', input), /operation_record_unreadable/); assert.equal(ran, 0);
});

test('the manager reports its storage for the storage page without reading the ledger', async t => {
  const f = await managerFixture(t), generation = await ready(f);
  f.docker.runner = async () => ({ ok: true, result: { output: 'x'.repeat(2000) } });
  const reap = { operation_id: id(), generation, request: { type: 'reap', workspace_id: workspace } };
  await f.projects.operate('101', 'execute', call(generation, { type: 'workspace_command', command: 'a' }));
  await f.projects.operate('101', 'execute', reap);
  await f.projects.operate('101', 'execute', call(generation, { type: 'workspace_read', path: 'b' }, id()));
  await f.projects.trajectories.settle();
  const report = await f.projects.storage(), usage = kind => report.usage.find(row => row.repository_id === '101' && row.kind === kind);
  assert.equal(usage('files').count, 1, 'the reap closed the workspace file'); assert.equal(usage('records:tool_result').count, 2);
  assert.equal(usage('open').count, 1, 'the workspace file reopened after the reap is still open'); assert.ok(usage('open').bytes > 2000);
  assert.ok(Number.isSafeInteger(report.database.bytes) && report.database.bytes > 0); assert.ok(report.disk.total_bytes > 0);
  assert.equal(report.migration, undefined); assert.equal(report.compaction, undefined); assert.equal(report.vacuum, undefined);
});

// #671: the manager's copies of runner-call bodies are removed once nothing replays them.
const daysAgo = days => new Date(Date.now() - days * 24 * 3600_000);
const entries = f => f.db.sql`SELECT * FROM trajectory_files ORDER BY created_at`;
const usageOf = async f => Object.fromEntries((await f.db.sql`SELECT kind, count, bytes FROM trajectory_usage WHERE repository_id = '101'`).map(row => [row.kind, row]));
const exists = (f, entry) => { try { statSync(join(f.root, 'trajectories', entry.path)); return true; } catch { return false; } };

test('files closed longer ago than the window go in the background; their calls replay as expired, running calls stay', async t => {
  const f = await managerFixture(t), generation = await ready(f), other = 'b'.repeat(48), recent = 'c'.repeat(48);
  await f.projects.parallelism('101', 4);
  let ran = 0; f.docker.runner = async (_container, request) => { ran++; return { ok: true, result: { exit_code: 0, output: 'done ' + request.command } }; };
  const old = call(generation, { type: 'workspace_command', command: 'old' }), fresh = { ...call(generation, { type: 'workspace_command', command: 'fresh' }), request: { type: 'workspace_command', command: 'fresh', workspace_id: recent } };
  await f.projects.operate('101', 'execute', old);
  await f.projects.operate('101', 'execute', { operation_id: id(), generation, request: { type: 'reap', workspace_id: workspace } });
  await f.projects.operate('101', 'execute', fresh);
  // A long command: its input is in a file that closed on idle while it runs; its result goes to a new file.
  const started = Promise.withResolvers(), finish = Promise.withResolvers(), long = { operation_id: id(), generation, request: { type: 'workspace_command', command: 'long', workspace_id: other } };
  f.docker.runner = async (_container, request) => { if (request.command === 'long') { started.resolve(); await finish.promise; } return { ok: true, result: { exit_code: 0, output: 'done ' + request.command } }; };
  const running = f.projects.operate('101', 'execute', long); await started.promise;
  // Closing syncs and closes each descriptor in the background; a pass skips a file whose descriptor is still listed, so
  // wait for that to finish and start from none: otherwise the pass legitimately removes nothing and the failure looks
  // like a wrong count instead of a file that was still open.
  f.projects.trajectories.closeAll(); await f.projects.trajectories.settle();
  assert.equal(f.projects.trajectories.handles.size, 0, 'every closed descriptor is released before the pass');
  // Everything but the fresh workspace's file closed days ago; the old workspace's file is the oldest, so the batch of
  // one below meets it first instead of depending on which random file id sorts first.
  const freshFile = (await one(f.db.sql`SELECT input_ref FROM operations WHERE id = ${fresh.operation_id}`)).input_ref.slice(0, 16);
  await f.db.sql`UPDATE trajectory_files SET closed_at = ${daysAgo(3)} WHERE id <> ${freshFile}`;
  await f.db.sql`UPDATE trajectory_files SET closed_at = ${daysAgo(4)} WHERE workspace_id = ${workspace}`;
  const before = await usageOf(f);
  const removed = await new TrajectoryExpiry(f.db, f.projects.trajectories, { batch: 1, pauseMs: 0 }).pass();
  const rows = await entries(f), byWorkspace = name => rows.filter(row => row.workspace_id === name);
  assert.equal(removed.files, 1, 'the old workspace file goes');
  for (const row of byWorkspace(workspace)) { assert.ok(row.expired_at && row.deleted_at, row.path); assert.equal(exists(f, row), false, row.path); }
  for (const row of [...byWorkspace(other), ...byWorkspace(recent)]) { assert.equal(row.expired_at, null, row.path); assert.equal(exists(f, row), true, row.path); }
  // Their calls are answered as expired, never run again or replayed with something else; the recent one still replays.
  ran = 0;
  await assert.rejects(f.projects.operate('101', 'execute', old), error => error.message === 'operation_result_expired' && error.status === 410);
  assert.equal((await f.projects.operate('101', 'execute', fresh)).result.output, 'done fresh'); assert.equal(ran, 0);
  // The ledger rows stay; the usage counters move the removed bytes to 'expired'.
  assert.ok((await one(f.db.sql`SELECT input_ref, input_sha256 FROM operations WHERE id = ${old.operation_id}`)).input_sha256);
  const after = await usageOf(f);
  assert.equal(after.expired.count, 1); assert.equal(after.expired.bytes, removed.bytes);
  assert.equal(after.files.count, before.files.count - 1); assert.equal(after.files.bytes, before.files.bytes - removed.bytes);
  assert.ok(after['records:tool_result'].count < before['records:tool_result'].count);
  // Once the long command ends its input file goes too, and the call still replays from its result's file.
  finish.resolve(); assert.equal((await running).result.output, 'done long');
  await f.projects.trajectories.settle();
  await f.db.sql`UPDATE trajectory_files SET closed_at = ${daysAgo(3)} WHERE workspace_id = ${other} AND closed_at IS NOT NULL`;
  assert.equal((await new TrajectoryExpiry(f.db, f.projects.trajectories, { pauseMs: 0 }).pass()).files, 1);
  assert.equal((await f.projects.operate('101', 'execute', long)).result.output, 'done long'); assert.equal(ran, 0);
  const state = await new TrajectoryExpiry(f.db, f.projects.trajectories).state();
  assert.equal(state.window_days, 2); assert.equal(state.last_pass.files, 1); assert.equal((await f.projects.storage()).expiry.window_days, 2);
});

test('the window follows the saved setting, and a restart removes the files a stopped pass had marked', async t => {
  const f = await managerFixture(t), generation = await ready(f);
  f.docker.runner = async () => ({ ok: true, result: { exit_code: 0, output: 'x' } });
  await f.projects.operate('101', 'execute', call(generation, { type: 'workspace_command', command: 'a' }));
  f.projects.trajectories.closeAll(); await f.projects.trajectories.settle();
  await f.db.sql`UPDATE trajectory_files SET closed_at = ${daysAgo(3)}`;
  await f.projects.setRetention({ payload_days: 5 });
  assert.equal((await new TrajectoryExpiry(f.db, f.projects.trajectories, { pauseMs: 0 }).pass()).files, 0, 'within a 5-day window');
  // A pass marked the entries and stopped before removing their files.
  const [entry] = await entries(f);
  await f.db.sql`UPDATE trajectory_files SET expired_at = now()`;
  f.restart();
  await new TrajectoryExpiry(f.db, f.projects.trajectories, { pauseMs: 0 }).pass();
  assert.equal(exists(f, entry), false); assert.ok((await entries(f))[0].deleted_at);
});

test('the expiry reads files and running calls through their indexes', async t => {
  // With sequential scans off the planner takes an index whenever one can serve the query: the partial indexes must.
  const f = await managerFixture(t), plan = query => f.db.transaction(async sql => {
    await sql`SET LOCAL enable_seqscan = off`;
    return (await sql.unsafe('EXPLAIN ' + query)).map(row => row['QUERY PLAN']).join(' | ');
  });
  const candidates = await plan(`SELECT id, repository_id, path, bytes, closed_at::text AS cursor FROM trajectory_files
    WHERE expired_at IS NULL AND closed_at IS NOT NULL AND closed_at < now() AND (closed_at, id) > (now() - interval '9 days', 'a') ORDER BY closed_at, id LIMIT 20`);
  assert.match(candidates, /Index Scan using trajectory_files_expiry/, candidates); assert.doesNotMatch(candidates, /Sort/, candidates);
  const running = await plan("SELECT input_ref FROM operations WHERE state = 'running'");
  assert.match(running, /operations_running/, running);
  const marked = await plan('SELECT id, path FROM trajectory_files WHERE expired_at IS NOT NULL AND deleted_at IS NULL ORDER BY expired_at LIMIT 100');
  assert.match(marked, /Index Scan using trajectory_files_removal/, marked); assert.doesNotMatch(marked, /Sort/, marked);
});

test('the manager answers a write that failed on a full disk with disk_full', async t => {
  const f = await managerFixture(t), generation = await ready(f), token = Buffer.from('disk-fixture');
  const { server, recovered } = createManagerServer({ projects: f.projects, token }); server.listen(0, '127.0.0.1'); await once(server, 'listening'); await recovered;
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  t.mock.method(console, 'error', () => {});
  t.mock.method(f.projects.trajectories, 'append', () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); });
  const client = new ManagerClient(`http://127.0.0.1:${server.address().port}`, token);
  await assert.rejects(client.call('POST', '/v1/projects/101/execute', call(generation, { type: 'workspace_command', command: 'a' })), error => error.code === 'disk_full' && error.status === 507);
});

test('closing a trajectory ahead of its delayed index insert records the file exactly once', async t => {
  const f = await managerFixture(t);
  await ready(f);
  const tr = f.projects.trajectories, insert = tr.insertEntry.bind(tr);
  const { promise, resolve } = Promise.withResolvers();
  tr.insertEntry = async handle => { await promise; await insert(handle); };
  const handle = tr.handle(Trajectories.scope('101', workspace));
  try { await tr.finish(handle); } finally { resolve(); }
  await tr.settle();
  await tr.finish(handle);
  const file = await one(f.db.sql`SELECT closed_at FROM trajectory_files WHERE id = ${handle.id}`);
  assert.ok(file.closed_at);
  const usage = await one(f.db.sql`SELECT count FROM trajectory_usage WHERE repository_id='101' AND kind='files'`);
  assert.equal(Number(usage.count), 1);
});
