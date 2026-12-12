import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { openStore, pgPlan, seed } from '../../../fixtures/store.mjs';
import { RetentionCleanup, retentionSettings, saveRetention, trajectoryDays } from '../../../../dist/storage/retention.js';
import { executeSubmitFeedback } from '../../../../dist/feedback/tool.js';
import { getFeedbackEntry } from '../../../../dist/feedback/storage.js';
import { runScope, TrajectoryError } from '../../../../dist/storage/trajectories.js';
import { Workspace } from '../../../../dist/agent/workspace.js';
import { Redactor } from '../../../../dist/agent/common.js';
import { beginRun } from '../../../../dist/tasks/trace.js';
import { removableWorkspaces } from '../../../../dist/projects/workspace-cleanup.js';
import { deliveryBody, deliverySummary, writeDeliveryBody } from '../../../../dist/storage/webhook-bodies.js';
import { browserEvidenceRoot } from '../../../../dist/browser/evidence.js';
import { browserEvidenceDir } from '../../../../dist/browser/runtime.js';
import { harness, setup, testPassword } from '../../../fixtures/helpers.mjs';
import { managerFixture } from '../../../fixtures/project-manager-fixture.mjs';
import { copyAll, copyGet, auditAll, auditGet } from '../../../fixtures/identity-copies.mjs';

// #671 C: cleanup by days. Settings in one place, validated and audited; a daily job removes payloads past their
// windows and keeps rows, accounting, audit and hashes.
const day = 24 * 3600_000, daysAgo = days => new Date(Date.now() - days * day).toISOString(), id = () => randomBytes(24).toString('hex');
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'storage-retention-')), store = await openStore(join(directory, 'control.sqlite'), Buffer.alloc(32, 8));
  // A test may close the store itself (a shutdown).
  t.after(() => { try { store.close(); } catch {} rmSync(directory, { recursive: true, force: true }); });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  for (const repo of ['101', '102']) { await seed(store, 'INSERT INTO repositories VALUES(?,?,?,?)', repo, 'fixture/project-' + repo, '10', 'a'); await seed(store, 'INSERT INTO policies(repository_id) VALUES(?)', repo); }
  return { store, directory };
}
const task = async (store, taskId, repo, status, updated = new Date().toISOString()) =>
  await seed(store, 'INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,updated_at,created_at) VALUES(?,?,?,?,?,?,?,?)', taskId, repo, 'review.issue', status, 'fixture', 1, updated, updated);
// A closed run file of a task with one tool call and its result; returns the result ref.
async function runFile(store, repo, taskId, run, closedDaysAgo) {
  const scope = runScope(repo, taskId, run);
  store.trajectories.append(scope, 'tool_call', 'op-' + run, { request: { type: 'workspace_read' } });
  const ref = store.trajectories.append(scope, 'tool_result', 'op-' + run, { output: 'x'.repeat(4000) });
  store.trajectories.close(scope.key);
  await store.trajectories.settle();
  await store.pg.sql`UPDATE trajectory_files SET closed_at=${new Date(daysAgo(closedDaysAgo))} WHERE id=${ref.split(':')[0]}`;
  return ref;
}
async function usage(store, repo) {
  await store.trajectories.usage.flush();
  return Object.fromEntries((await store.pg.sql`SELECT kind, count, bytes FROM trajectory_usage WHERE repository_id=${repo}`).map(row => [row.kind, row]));
}
const fileEntry = async (store, ref) => (await store.pg.sql`SELECT * FROM trajectory_files WHERE id=${ref.split(':')[0]}`)[0];

test('settings default to keeping everything, validate their ranges per field, and every change is audited', async t => {
  const { store } = await fixture(t);
  assert.deepEqual(retentionSettings(store), { trajectory_days: null, trajectory_days_by_project: {}, manager_payload_days: 2, workspace_finished_days: 1, workspace_failed_days: 7, webhook_payload_days: null, project_notes_keep_versions: 50, project_notes_keep_days: 30, feedback_days: null });
  const refused = (input, field) => assert.rejects(saveRetention(store, 'admin', input), error => error.code === 'storage_retention_invalid' && error.field === field, JSON.stringify(input));
  await refused({ trajectory_days: 0 }, 'trajectory_days'); await refused({ trajectory_days: 3651 }, 'trajectory_days'); await refused({ trajectory_days: 1.5 }, 'trajectory_days');
  await refused({ manager_payload_days: null }, 'manager_payload_days'); await refused({ webhook_payload_days: 6 }, 'webhook_payload_days');
  await refused({ feedback_days: 0 }, 'feedback_days'); await refused({ feedback_days: 3651 }, 'feedback_days');
  await refused({ workspace_failed_days: '7' }, 'workspace_failed_days'); await refused({ unknown: 1 }, 'unknown');
  await refused({ trajectory_days_by_project: { 999: 5 } }, 'trajectory_days_by_project'); await refused({ trajectory_days_by_project: { 101: 0 } }, 'trajectory_days_by_project');
  await assert.rejects(saveRetention(store, 'admin', {}), error => error.code === 'storage_retention_invalid');
  assert.equal((await auditGet(store, "SELECT count(*) n FROM audit WHERE action='storage.retention.updated'")).n, 0, 'a refused change is neither saved nor audited');
  const saved = await saveRetention(store, 'admin', { trajectory_days: 30, trajectory_days_by_project: { 102: 90 }, webhook_payload_days: 7, workspace_finished_days: 3 });
  assert.deepEqual([saved.trajectory_days, saved.trajectory_days_by_project, saved.webhook_payload_days, saved.workspace_finished_days, saved.manager_payload_days], [30, { 102: 90 }, 7, 3, 2]);
  assert.deepEqual([trajectoryDays(saved, '101'), trajectoryDays(saved, '102')], [30, 90]);
  // A later change keeps the other fields; null removes a project's override or turns a window off.
  const next = await saveRetention(store, 'admin', { trajectory_days_by_project: { 102: null }, trajectory_days: null });
  assert.deepEqual([next.trajectory_days, next.trajectory_days_by_project, next.webhook_payload_days], [null, {}, 7]);
  assert.deepEqual((await auditAll(store, "SELECT user_id,action,resource_id FROM audit WHERE action='storage.retention.updated'")).map(row => [row.user_id, row.resource_id]), [['admin', 'storage_retention'], ['admin', 'storage_retention']]);
});

test('only super administrators read and change the settings through the console API', async t => {
  const h = await harness(t), { admin } = await setup(h);
  const view = await admin('/api/storage/retention');
  assert.equal(view.status, 200); assert.equal(view.value.settings.manager_payload_days, 2); assert.deepEqual(view.value.bounds.webhook_payload_days, [7, 3650]);
  assert.equal((await admin('/api/storage/retention', 'PUT', { trajectory_days: 0 })).value.error, 'storage_retention_invalid');
  const saved = await admin('/api/storage/retention', 'PUT', { trajectory_days: 14 });
  assert.equal(saved.status, 200); assert.equal(saved.value.settings.trajectory_days, 14);
  const password = testPassword(); await admin('/api/users', 'POST', { username: 'member', password, role: 'project_admin', repository_ids: [] });
  const member = h.client(); await member('/api/auth/login', 'POST', { username: 'member', password });
  assert.equal((await member('/api/storage/retention')).status, 403); assert.equal((await member('/api/storage/retention', 'PUT', { trajectory_days: 1 })).status, 403);
});

test('the daily cleanup removes the files of ended tasks past their window and keeps rows, accounting and the rest', async t => {
  const { store, directory } = await fixture(t);
  await task(store, 'done', '101', 'succeeded'); await task(store, 'retrying', '101', 'retry_wait'); await task(store, 'other', '102', 'failed');
  const old = await runFile(store, '101', 'done', 'r1', 40), recent = await runFile(store, '101', 'done', 'r2', 2), waiting = await runFile(store, '101', 'retrying', 'r3', 40), kept = await runFile(store, '102', 'other', 'r4', 40);
  // A conversation's turns are read again when it continues: never removed here.
  const turn = store.trajectories.scopeOf({ id: 'turn-1', conversation_id: 'c1', repository_id: '101' });
  const conversation = store.trajectories.append(turn, 'log', 'l', { text: 'hello' }); store.trajectories.close(turn.key);
  await store.trajectories.settle();
  await store.pg.sql`UPDATE trajectory_files SET closed_at=${new Date(daysAgo(40))} WHERE id=${conversation.split(':')[0]}`;
  await saveRetention(store, 'admin', { trajectory_days: 30, trajectory_days_by_project: { 102: 60 } });
  const before = await usage(store, '101'), oldEntry = await fileEntry(store, old);
  const result = await new RetentionCleanup(store, undefined, { batch: 1 }).run();
  assert.deepEqual(result.trajectories, { count: 1, bytes: oldEntry.bytes, failed: 0 });
  const entry = await fileEntry(store, old);
  assert.ok(entry.expired_at && entry.deleted_at); assert.equal(existsSync(join(directory, 'trajectories', entry.path)), false);
  await assert.rejects(store.trajectories.read(old), error => error instanceof TrajectoryError && error.code === 'trajectory_expired');
  for (const ref of [recent, waiting, kept, conversation]) assert.ok(await store.trajectories.read(ref), 'within its window, a task still going, a longer project window, a conversation');
  const after = await usage(store, '101');
  assert.equal(after.files.count, before.files.count - 1); assert.equal(after.files.bytes, before.files.bytes - oldEntry.bytes);
  assert.deepEqual([after.expired.count, after.expired.bytes], [1, oldEntry.bytes]); assert.equal(after['records:tool_result'].count, before['records:tool_result'].count - 1);
  assert.equal(new RetentionCleanup(store).state().trajectories.count, 1);
  // The task ended long ago; if it ran again with the same keys, the removed result is answered as expired, never run.
  const calls = [], manager = { async call(...args) { calls.push(args); return { ok: true, result: {} }; } };
  const done = copyGet(store, "SELECT * FROM tasks WHERE id='done'"), runRow = await beginRun(store, done, 'attempt', {});
  const workspace = new Workspace(store, manager, { ...done, attempt: 1, generation: 1, workspace_id: 'w', trace_run_id: runRow.id }, new Redactor(), async () => {}, () => {});
  await workspace.call('step', { type: 'workspace_read', path: 'a.txt' });
  const row = copyGet(store, "SELECT * FROM task_tools WHERE task_id='done'");
  store.trajectories.close(runScope('101', 'done', runRow.id).key);
  await store.trajectories.settle();
  await store.trajectories.expire([{ id: row.result_ref.split(':')[0] }]);
  await assert.rejects(workspace.call('step', { type: 'workspace_read', path: 'a.txt' }), error => error.code === 'operation_result_expired' && error.state === 'waiting_environment');
  assert.equal(calls.length, 1); assert.ok(copyGet(store, "SELECT 1 FROM task_tools WHERE task_id='done'"), 'the row stays');
});

test('webhook bodies past their window are emptied with their hash kept; a body an executor still needs stays; a cursor saves rereading', async t => {
  const { store } = await fixture(t);
  const insert = (key, days, body) => seed(store, `INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response)
    VALUES(?,'a',NULL,'101',?,'issues','app','accepted',0,?,202,'{}',?,1,'{}')`, key, key, daysAgo(days), Buffer.from(body));
  await insert('old', 10, '{"action":"opened","body":"' + 'x'.repeat(500) + '"}'); await insert('forwarding', 10, '{"action":"edited"}'); await insert('new', 1, '{"action":"closed"}');
  await seed(store, "INSERT INTO external_clients(id,repository_id,name,auth_type,trust,created_at) VALUES('client','101','fixture','token','trusted',?)", new Date().toISOString());
  await seed(store, "INSERT INTO external_subscriptions(id,client_id,repository_id,name,url,secret,filters,created_at) VALUES('sub','client','101','fixture','https://x.invalid','s','{}',?)", new Date().toISOString());
  await seed(store, "INSERT INTO external_deliveries(id,subscription_id,repository_id,source_id,version,state,created_at) VALUES('x','sub','101','forwarding',1,'retry',?)", new Date().toISOString());
  await saveRetention(store, 'admin', { webhook_payload_days: 7 });
  const body = copyGet(store, "SELECT payload FROM deliveries WHERE id='old'").payload;
  const result = await new RetentionCleanup(store).run();
  assert.deepEqual(result.deliveries, { count: 1, bytes: body.length, failed: 0 });
  const old = copyGet(store, "SELECT * FROM deliveries WHERE id='old'");
  assert.equal(old.payload.length, 0); assert.equal(old.payload_sha256, createHash('sha256').update(body).digest('hex')); assert.equal(old.payload_bytes, body.length);
  assert.ok(old.payload_removed_at); assert.deepEqual([old.status, old.http_status, old.request_headers], ['accepted', 202, '{}']);
  assert.ok(copyGet(store, "SELECT payload FROM deliveries WHERE id='forwarding'").payload.length > 0); assert.ok(copyGet(store, "SELECT payload FROM deliveries WHERE id='new'").payload.length > 0);
  assert.deepEqual((await new RetentionCleanup(store).run()).deliveries, { count: 0, bytes: 0, failed: 0 }, 'rows behind the cursor are not read again');
  // Once the executor has been sent the delivery, its body goes at the next pass even though the cursor moved on.
  await seed(store, "UPDATE external_deliveries SET state='succeeded' WHERE id='x'");
  assert.deepEqual((await new RetentionCleanup(store).run()).deliveries.count, 1);
  assert.equal(copyGet(store, "SELECT length(payload) n FROM deliveries WHERE id='forwarding'").n, 0);
  assert.deepEqual(new RetentionCleanup(store).state().deliveries_skipped, []);
});

// #1403: a body kept in its own file loses the file when its window passes; the row keeps the hash, size and list summary.
test('webhook bodies kept in files are removed with their window, except one an executor still needs', async t => {
  const { store } = await fixture(t);
  const insert = async (key, days, text) => {
    const body = Buffer.from(text), stored = await writeDeliveryBody(store, '101', key, body);
    await seed(store, `INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response,
      payload_ref,payload_sha256,payload_bytes,payload_summary) VALUES(?,'a',NULL,'101',?,'issues','app','accepted',0,?,202,'{}',x'',1,'{}',?,?,?,?)`,
      key, key, daysAgo(days), stored.ref, stored.sha256, stored.bytes, deliverySummary(body));
    return { ...stored, path: join(store.webhookBodiesDir, stored.ref) };
  };
  const text = action => JSON.stringify({ action, repository: { full_name: 'fixture/project' }, body: 'x'.repeat(3000) });
  const old = await insert('old', 10, text('opened')), forwarding = await insert('forwarding', 10, text('edited')), recent = await insert('new', 1, text('closed'));
  await seed(store, "INSERT INTO external_clients(id,repository_id,name,auth_type,trust,created_at) VALUES('client','101','fixture','token','trusted',?)", new Date().toISOString());
  await seed(store, "INSERT INTO external_subscriptions(id,client_id,repository_id,name,url,secret,filters,created_at) VALUES('sub','client','101','fixture','https://x.invalid','s','{}',?)", new Date().toISOString());
  await seed(store, "INSERT INTO external_deliveries(id,subscription_id,repository_id,source_id,version,state,created_at) VALUES('x','sub','101','forwarding',1,'retry',?)", new Date().toISOString());
  await saveRetention(store, 'admin', { webhook_payload_days: 7 });
  assert.deepEqual((await new RetentionCleanup(store).run()).deliveries, { count: 1, bytes: old.bytes, failed: 0 });
  const row = copyGet(store, "SELECT * FROM deliveries WHERE id='old'");
  assert.equal(existsSync(old.path), false);
  assert.deepEqual([row.payload.length, row.payload_ref, row.payload_sha256, row.payload_bytes], [0, null, old.sha256, old.bytes]); assert.ok(row.payload_removed_at);
  assert.equal(JSON.parse(row.payload_summary).repository.full_name, 'fixture/project', 'the list still names the repository');
  assert.equal(deliveryBody(store, row).length, 0, 'a removed body reads as empty, as before');
  assert.equal(existsSync(forwarding.path), true); assert.equal(existsSync(recent.path), true);
  await seed(store, "UPDATE external_deliveries SET state='succeeded' WHERE id='x'");
  assert.equal((await new RetentionCleanup(store).run()).deliveries.count, 1);
  assert.equal(existsSync(forwarding.path), false); assert.equal(copyGet(store, "SELECT payload_ref FROM deliveries WHERE id='forwarding'").payload_ref, null);
});

test('deleting a project after its files expired leaves no totals behind', async t => {
  const { store } = await fixture(t);
  await task(store, 'done', '101', 'succeeded'); await runFile(store, '101', 'done', 'r1', 40); await runFile(store, '101', 'done', 'r2', 40); await runFile(store, '101', 'done', 'r3', 1);
  await saveRetention(store, 'admin', { trajectory_days: 30 });
  await new RetentionCleanup(store).run();
  assert.equal((await usage(store, '101')).expired.count, 2);
  await store.trajectories.remove({ repository_id: '101' });
  assert.deepEqual(await usage(store, '101'), {});
  assert.equal((await store.pg.sql`SELECT count(*)::int AS n FROM trajectory_files WHERE repository_id='101'`)[0].n, 0);
  // A conversation removed after its project's files expired adjusts only its own totals.
  await task(store, 'other', '102', 'failed'); await runFile(store, '102', 'other', 'r4', 40);
  const turn = store.trajectories.scopeOf({ id: 'turn-1', conversation_id: 'c1', repository_id: '102' }); store.trajectories.append(turn, 'log', 'l', {}); store.trajectories.close(turn.key);
  await store.trajectories.settle();
  await new RetentionCleanup(store).run();
  await store.trajectories.remove({ conversation_id: 'c1' });
  const left = await usage(store, '102');
  assert.deepEqual([left.files?.count ?? 0, left.expired.count], [0, 1]); assert.ok(Object.values(left).every(row => row.count >= 0 && row.bytes >= 0));
});

test('one file that cannot be removed is counted and left for later; the rest of the pass goes on', async t => {
  const { store } = await fixture(t);
  await task(store, 'done', '101', 'succeeded'); const ref = await runFile(store, '101', 'done', 'r1', 40);
  // An entry marked by a stopped pass whose path is not under the trajectories directory.
  await store.pg.sql`INSERT INTO trajectory_files(id,repository_id,path,created_at,closed_at,bytes,records,counts,expired_at)
    VALUES('bad0bad0bad0bad0','101','../../escape',${new Date(daysAgo(50))},${new Date(daysAgo(50))},1,1,'{}',${new Date(daysAgo(1))})`;
  await seed(store, `INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response)
    VALUES('d','a',NULL,'101','d','issues','app','accepted',0,?,202,'{}',?,1,'{}')`, daysAgo(10), Buffer.from('{"action":"opened"}'));
  await saveRetention(store, 'admin', { trajectory_days: 30, webhook_payload_days: 7 });
  t.mock.method(console, 'error', () => {});
  const result = await new RetentionCleanup(store).run();
  assert.equal(result.trajectories.failed, 1); assert.equal(result.trajectories.count, 1); assert.match(result.last_error, /trajectory_ref_invalid/);
  await assert.rejects(store.trajectories.read(ref), error => error.code === 'trajectory_expired');
  assert.equal(result.deliveries.count, 1); assert.equal(copyGet(store, "SELECT length(payload) n FROM deliveries WHERE id='d'").n, 0);
  assert.equal((await store.pg.sql`SELECT deleted_at FROM trajectory_files WHERE id='bad0bad0bad0bad0'`)[0].deleted_at, null, 'kept for a later pass');
});

test('stopping waits for a pass in progress, which ends at its next step, before the store closes', async t => {
  const { store } = await fixture(t);
  await task(store, 'done', '101', 'succeeded');
  for (let i = 0; i < 5; i++) await runFile(store, '101', 'done', 'r' + i, 40);
  await saveRetention(store, 'admin', { trajectory_days: 30 });
  const cleanup = new RetentionCleanup(store, undefined, { batch: 1 }), errors = [];
  const deleting = Promise.withResolvers(), resume = Promise.withResolvers();
  const deleted = store.trajectories.deleted.bind(store.trajectories);
  t.mock.method(store.trajectories, 'deleted', async file => {
    deleting.resolve();
    await resume.promise;
    return deleted(file);
  });
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  const running = cleanup.run();
  await deleting.promise;
  const stopping = cleanup.stop();
  resume.resolve();
  await stopping;
  store.close();
  assert.deepEqual(await running, {}); assert.deepEqual(errors, []);
  assert.deepEqual(await cleanup.run(), {}, 'a stopped cleanup does not start another pass');
});

test('the manager window follows the setting, and the manager checks it', async t => {
  const { store } = await fixture(t), calls = [];
  let window = 2;
  const manager = { async call(method, path, input) { calls.push([method, path, input]); if (method === 'GET') return { expiry: { window_days: window } }; if (method === 'PUT' && path === '/v1/storage/retention') window = input.payload_days; return {}; } };
  const cleanup = new RetentionCleanup(store, manager);
  await cleanup.run(); assert.deepEqual(calls.filter(call => call[0] === 'PUT'), [], 'already in step');
  await saveRetention(store, 'admin', { manager_payload_days: 5 });
  assert.equal((await cleanup.run()).manager_window, 5); assert.deepEqual(calls.filter(call => call[1] === '/v1/storage/retention').at(-1), ['PUT', '/v1/storage/retention', { payload_days: 5 }]);
  const failing = new RetentionCleanup(store, { call: async () => { throw new Error('manager_unavailable'); } });
  t.mock.method(console, 'error', () => {});
  assert.equal((await failing.run()).manager_window, null);
  const f = await managerFixture(t);
  for (const days of [0, 366, 1.5, '3']) await assert.rejects(f.projects.setRetention({ payload_days: days }), /invalid_retention/);
  await assert.rejects(f.projects.setRetention({ payload_days: 3, other: 1 }), /invalid_retention/);
  assert.equal((await f.projects.setRetention({ payload_days: 9 })).window_days, 9); assert.equal((await f.projects.storage()).expiry.window_days, 9);
});

test('task workspaces follow the configured days', async t => {
  const { store } = await fixture(t), finished = id(), failed = id(), unowned = id(), now = Date.now();
  await task(store, 'f1', '101', 'succeeded', daysAgo(2)); await task(store, 'f2', '101', 'failed', daysAgo(4));
  for (const [workspace, taskId] of [[finished, 'f1'], [failed, 'f2']])
    await seed(store, "INSERT INTO task_workspaces(repository_id,workspace_id,task_id,task_kind,object_number,kind,created_at) VALUES('101',?,?,'review.issue',1,'task',?)", workspace, taskId, daysAgo(5));
  // Last active five days ago; the finished task was updated two days ago, the failed one four.
  const entries = [finished, failed, unowned].map(name => ({ name, active_at: now - 5 * day }));
  const removable = async () => (await removableWorkspaces(store, '101', entries, now)).map(entry => entry.name).sort();
  assert.deepEqual(await removable(), [finished, unowned].sort(), 'defaults: a day after finishing, a week after failing');
  await saveRetention(store, 'admin', { workspace_finished_days: 3, workspace_failed_days: 3 });
  assert.deepEqual(await removable(), [failed, unowned].sort(), 'three days for both; a directory no record names follows the finished days');
  await saveRetention(store, 'admin', { workspace_finished_days: 6 });
  assert.deepEqual(await removable(), [failed]);
});

test('the cleanup reads deliveries through their indexes', async t => {
  const { store } = await fixture(t); new RetentionCleanup(store);
  const deliveries = await pgPlan(store, 'SELECT id, received_at, payload FROM deliveries WHERE payload_removed_at IS NULL AND received_at < $1 AND (received_at, id) > ($2, $3) ORDER BY received_at, id LIMIT $4');
  assert.match(deliveries, /delivery_body_kept/, deliveries); assert.doesNotMatch(deliveries, /Sort/, deliveries);
  const forwarding = await pgPlan(store, "SELECT source_id FROM external_deliveries WHERE source_id = ANY($1::text[]) AND state IN ('pending', 'retry', 'sending')");
  assert.match(forwarding, /external_delivery_waiting/, forwarding);
});

test('browser evidence cleanup counts real file bytes and leaves unsanitized names alone', async t => {
  const { store } = await fixture(t);
  await saveRetention(store, 'admin', { trajectory_days: 30 });
  await task(store, 'ev-old', '101', 'succeeded', daysAgo(40));
  const root = browserEvidenceRoot(store);
  const dir = browserEvidenceDir(root, 'ev-old');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = Buffer.alloc(2048, 7);
  writeFileSync(join(dir, 'step-1.png'), payload);
  writeFileSync(join(dir, 'steps.json'), '{"steps":[1]}');
  const expected = payload.length + Buffer.byteLength('{"steps":[1]}');
  const odd = join(root, 'bad name');
  mkdirSync(odd, { recursive: true, mode: 0o700 });
  writeFileSync(join(odd, 'x.bin'), Buffer.alloc(512, 1));
  const result = await new RetentionCleanup(store, undefined, { batch: 1 }).run();
  assert.equal(result.evidence.count, 1);
  assert.equal(result.evidence.bytes, expected);
  assert.equal(result.evidence.failed, 0);
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(odd), true, 'a directory whose name would be rewritten must not be deleted');
});

test('dispatch failure evidence follows the explicit project trajectory window; default keep preserves records',async t=>{
 const {store}=await fixture(t);
 for(const [event,repo] of [['bounded','101'],['keep','102']]){await seed(store, "INSERT INTO dispatch_events(id,repository_id,event_key,type,source,summary,facts,options,state,created_at) VALUES(?,?,?,'probe','fixture','retention','{}','[]','pending',?)",event,repo,event,daysAgo(10));for(const [attempt,age] of [[1,5],[2,0]])await store.pg.sql`INSERT INTO dispatch_failures VALUES(${event},${attempt},${daysAgo(age)},${JSON.stringify({code:'fixture_failure'})},0,0)`;}
 let cleanup=new RetentionCleanup(store);t.after(()=>cleanup.stop());await cleanup.run();assert.equal((await store.pg.sql`SELECT count(*) n FROM dispatch_failures`)[0].n,4);
 await saveRetention(store,'admin',{trajectory_days_by_project:{101:1}});const result=await cleanup.run();assert.equal(result.dispatch_failures.count,1);
 assert.deepEqual((await store.pg.sql`SELECT event_id,attempt FROM dispatch_failures ORDER BY event_id,attempt`).map(r=>[r.event_id,r.attempt]),[['bounded',2],['keep',1],['keep',2]]);
 assert.equal(copyGet(store, "SELECT state FROM dispatch_events WHERE id='bounded'").state,'pending','retention never stops retries');
});

test('#1122 inactive dispatch_threads past the project trajectory window are pruned while active or pending threads stay',async t=>{
 const {store}=await fixture(t);
 await task(store,'active-task','101','running',daysAgo(10));
 await seed(store, "INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at) VALUES('101:event:old','101','event',NULL,'[]','old',NULL,?)",daysAgo(5));
 await seed(store, "INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at) VALUES('101:issue:9','101','issue',9,'[]','active','active-task',?)",daysAgo(5));
 await seed(store, "INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at) VALUES('102:event:keep','102','event',NULL,'[]','keep',NULL,?)",daysAgo(5));
 await saveRetention(store,'admin',{trajectory_days_by_project:{101:1}});
 const cleanup=new RetentionCleanup(store);t.after(()=>cleanup.stop());
 const result=await cleanup.run();
 assert.equal(result.dispatch_threads.count,1);
 assert.deepEqual(copyAll(store, 'SELECT thread_key FROM dispatch_threads ORDER BY thread_key').map(r=>r.thread_key),['101:issue:9','102:event:keep']);
});

test('feedback cleanup sweeps stale orphan files even when feedback_days is null, and prunes expired entries when feedback_days is set', async t => {
  const { store } = await fixture(t);
  const oldRes = (await executeSubmitFeedback({
    store,
    idempotencyScope: 'ret:1',
    now: () => Date.now() - 40 * day,
    snapshot: () => ({
      source_kind: 'project_role',
      untrusted_context: false,
      repository_id: '101',
      repository_full_name: 'fixture/project-101',
      role: { role_id: 'dev', system_prompt: 'sys', offered_tools: ['submit_feedback'] },
      harness: { id: 'pi' },
      model: { name: 'm' },
    }),
  }, { category: 'tool', severity: 'medium', title: 'Old feedback', context: 'c', problem: 'p', suggestion: 's' }));
  assert.equal(oldRes.accepted, true);
  const oldEntry = (await getFeedbackEntry(store, oldRes.feedback_id));
  const freshRes = (await executeSubmitFeedback({
    store,
    idempotencyScope: 'ret:2',
    now: () => Date.now() - day,
    snapshot: () => ({
      source_kind: 'project_role',
      untrusted_context: false,
      repository_id: '101',
      repository_full_name: 'fixture/project-101',
      role: { role_id: 'dev', system_prompt: 'sys', offered_tools: ['submit_feedback'] },
      harness: { id: 'pi' },
      model: { name: 'm' },
    }),
  }, { category: 'skill', severity: 'low', title: 'Fresh feedback', context: 'c', problem: 'p', suggestion: 's' }));
  assert.equal(freshRes.accepted, true);
  const freshEntry = (await getFeedbackEntry(store, freshRes.feedback_id));
  const orphanShard = join(store.feedbackDir, 'ff');
  mkdirSync(orphanShard, { recursive: true, mode: 0o700 });
  const staleOrphan = join(orphanShard, 'ff00stale1.json.gz');
  const staleTmp = join(orphanShard, 'ff00stale2.json.gz.a1b2c3d4e5f6.tmp');
  const recentOrphan = join(orphanShard, 'ff00recent.json.gz');
  for (const p of [staleOrphan, staleTmp, recentOrphan]) writeFileSync(p, Buffer.from('orphan'));
  const twoHoursAgo = new Date(Date.now() - 2 * 3600_000);
  utimesSync(staleOrphan, twoHoursAgo, twoHoursAgo);
  utimesSync(staleTmp, twoHoursAgo, twoHoursAgo);

  const cleanup = new RetentionCleanup(store);
  t.after(() => cleanup.stop());
  // Default feedback_days = null: keeps both indexed entries, sweeps >1h orphans only.
  const first = await cleanup.run();
  assert.equal(first.feedback.count, 2);
  assert.equal(existsSync(staleOrphan), false);
  assert.equal(existsSync(staleTmp), false);
  assert.equal(existsSync(recentOrphan), true, 'orphans younger than 1 hour are left alone');
  assert.equal(copyGet(store, 'SELECT count(*) n FROM feedback_entries').n, 2);

  // Explicit feedback_days = 30: removes oldEntry index + file, retains freshEntry.
  await saveRetention(store, 'admin', { feedback_days: 30 });
  const second = await cleanup.run();
  assert.equal(second.feedback.count, 1);
  assert.equal(existsSync(join(store.feedbackDir, oldEntry.payload_relpath)), false);
  assert.equal(existsSync(join(store.feedbackDir, freshEntry.payload_relpath)), true);
  assert.deepEqual(copyAll(store, 'SELECT id FROM feedback_entries').map(r => r.id), [freshEntry.id]);
});
