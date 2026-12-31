import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { openStore, pgPlan, seed } from '../../../fixtures/store.mjs';
import {
  CI_DELIVERY_EVENTS,
  CI_DELIVERY_PAYLOAD_RETENTION_DAYS,
  CI_DELIVERY_ROW_RETENTION_DAYS,
  resolveCiDeliveryRetentionFromEnv,
  RetentionCleanup,
  retentionSettings,
  saveRetention,
  trajectoryDays,
} from '../../../../dist/storage/retention.js';
import {
  PROCESSED_DELIVERIES_RETENTION_DAYS,
  WEBHOOK_INBOX_RETENTION_DAYS,
  WEBHOOK_PRUNE_BATCH_SIZE,
} from '../../../../dist/app/webhook-processor.js';
import { dispatchPayloads, storeDispatchPayloads } from '../../../../dist/storage/dispatch-payloads.js';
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
  assert.deepEqual(view.value.ci_deliveries, { payload_days: 3, row_days: 7 });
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

test('webhook bodies past their window are emptied with their hash kept; a body still in webhook_inbox stays; a cursor saves rereading', async t => {
  const { store } = await fixture(t);
  const insert = (key, days, body) => seed(store, `INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response)
    VALUES(?,'a',NULL,'101',?,'issues','app','accepted',0,?,202,'{}',?,1,'{}')`, key, key, daysAgo(days), Buffer.from(body));
  await insert('old', 10, '{"action":"opened","body":"' + 'x'.repeat(500) + '"}'); await insert('pending-inbox', 10, '{"action":"edited"}'); await insert('new', 1, '{"action":"closed"}');
  const now = Date.now();
  await store.pg.sql`INSERT INTO webhook_inbox(delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, created_at, updated_at)
    VALUES('pending-inbox', 'repo:101:default', 'a', 'ep', '101', 'pending-inbox', 'issues', 'edited', 'processing', ${now}, ${now})`;
  await saveRetention(store, 'admin', { webhook_payload_days: 7 });
  const body = copyGet(store, "SELECT payload FROM deliveries WHERE id='old'").payload;
  const result = await new RetentionCleanup(store).run();
  assert.deepEqual(result.deliveries, { count: 1, bytes: body.length, failed: 0 });
  const old = copyGet(store, "SELECT * FROM deliveries WHERE id='old'");
  assert.equal(old.payload.length, 0); assert.equal(old.payload_sha256, createHash('sha256').update(body).digest('hex')); assert.equal(old.payload_bytes, body.length);
  assert.ok(old.payload_removed_at); assert.deepEqual([old.status, old.http_status, old.request_headers], ['accepted', 202, '{}']);
  assert.ok(copyGet(store, "SELECT payload FROM deliveries WHERE id='pending-inbox'").payload.length > 0); assert.ok(copyGet(store, "SELECT payload FROM deliveries WHERE id='new'").payload.length > 0);
  assert.deepEqual((await new RetentionCleanup(store).run()).deliveries, { count: 0, bytes: 0, failed: 0 }, 'rows behind the cursor are not read again');
  // Once the inbox finishes processing the delivery, its body goes at the next pass even though the cursor moved on.
  await store.pg.sql`UPDATE webhook_inbox SET state='completed' WHERE delivery_record_id='pending-inbox'`;
  assert.deepEqual((await new RetentionCleanup(store).run()).deliveries.count, 1);
  assert.equal(copyGet(store, "SELECT length(payload) n FROM deliveries WHERE id='pending-inbox'").n, 0);
  assert.deepEqual(new RetentionCleanup(store).state().deliveries_skipped, []);
});

// #1403: a body kept in its own file loses the file when its window passes; the row keeps the hash, size and list summary.
test('webhook bodies kept in files are removed with their window, except one still in webhook_inbox', async t => {
  const { store } = await fixture(t);
  const insert = async (key, days, text) => {
    const body = Buffer.from(text), stored = await writeDeliveryBody(store, '101', key, body);
    await seed(store, `INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response,
      payload_ref,payload_sha256,payload_bytes,payload_summary) VALUES(?,'a',NULL,'101',?,'issues','app','accepted',0,?,202,'{}',x'',1,'{}',?,?,?,?)`,
      key, key, daysAgo(days), stored.ref, stored.sha256, stored.bytes, deliverySummary(body));
    return { ...stored, path: join(store.webhookBodiesDir, stored.ref) };
  };
  const text = action => JSON.stringify({ action, repository: { full_name: 'fixture/project' }, body: 'x'.repeat(3000) });
  const old = await insert('old', 10, text('opened')), pendingInbox = await insert('pending-inbox', 10, text('edited')), recent = await insert('new', 1, text('closed'));
  const now = Date.now();
  await store.pg.sql`INSERT INTO webhook_inbox(delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, created_at, updated_at)
    VALUES('pending-inbox', 'repo:101:default', 'a', 'ep', '101', 'pending-inbox', 'issues', 'edited', 'pending', ${now}, ${now})`;
  await saveRetention(store, 'admin', { webhook_payload_days: 7 });
  assert.deepEqual((await new RetentionCleanup(store).run()).deliveries, { count: 1, bytes: old.bytes, failed: 0 });
  const row = copyGet(store, "SELECT * FROM deliveries WHERE id='old'");
  assert.equal(existsSync(old.path), false);
  assert.deepEqual([row.payload.length, row.payload_ref, row.payload_sha256, row.payload_bytes], [0, null, old.sha256, old.bytes]); assert.ok(row.payload_removed_at);
  assert.equal(JSON.parse(row.payload_summary).repository.full_name, 'fixture/project', 'the list still names the repository');
  assert.equal(deliveryBody(store, row).length, 0, 'a removed body reads as empty, as before');
  assert.equal(existsSync(pendingInbox.path), true); assert.equal(existsSync(recent.path), true);
  await store.pg.sql`UPDATE webhook_inbox SET state='completed' WHERE delivery_record_id='pending-inbox'`;
  assert.equal((await new RetentionCleanup(store).run()).deliveries.count, 1);
  assert.equal(existsSync(pendingInbox.path), false); assert.equal(copyGet(store, "SELECT payload_ref FROM deliveries WHERE id='pending-inbox'").payload_ref, null);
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
  const inboxPending = await pgPlan(store, "SELECT delivery_record_id FROM webhook_inbox WHERE delivery_record_id = ANY($1::text[]) AND state IN ('pending', 'processing')");
  assert.match(inboxPending, /webhook_inbox_(?:delivery_record_id_key|queue_open)/, inboxPending);
  assert.doesNotMatch(inboxPending, /Seq Scan/, inboxPending);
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

test('#301 hot tables enforce safe default retention when trajectory_days is null while preserving active rows and historical ledgers', async t => {
  const { store } = await fixture(t);
  const nowMs = Date.parse('2026-12-23T12:00:00.000Z');
  const agoIso = days => new Date(nowMs - days * day).toISOString();
  const agoDate = days => new Date(nowMs - days * day);
  const agoMs = days => nowMs - days * day;
  const sql = store.pg.sql;

  // 1. Tasks (active, dormant open bot PR, ended) + historical archive/ledger rows aged 60 days.
  await task(store, 't-running', '101', 'running', agoIso(60));
  await task(store, 't-dormant-open', '101', 'pr_opened', agoIso(60));
  await task(store, 't-ended', '101', 'succeeded', agoIso(60));
  await seed(store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',42,'PR_42','9','101','bot/issue-42',?,'t-dormant-open',1)", 'a'.repeat(40));
  await sql`INSERT INTO bot_pr_states(repository_id,number,state,updated_at) VALUES('101',42,'open',${agoIso(60)})`;
  await sql`INSERT INTO task_history(task_id,type,data,created_at) VALUES('t-ended','note','{"keep":true}',${agoDate(60)})`;
  await sql`INSERT INTO task_logs(id,task_id,repository_id,content,created_at) VALUES('log-hist','t-ended','101','{"type":"log"}',${agoDate(60)})`;
  await sql`INSERT INTO task_tools(id,task_id,state,request) VALUES('tool-hist','t-ended','succeeded','{}')`;
  await sql`INSERT INTO model_requests(id,repository_id,task_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state)
    VALUES('mr-hist','101','t-ended','mr-hist','m1','m1',${agoDate(60)},${agoDate(60)},200,'received')`;
  await sql`INSERT INTO role_run_events(run_id,seq,task_id,lease_epoch,type,category,source_version,digest,history_ref,created_at)
    VALUES('run-hist',1,'t-ended',1,'note','role','v1','sha','task_history:1',${agoDate(60)})`;
  await sql`INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response)
    VALUES('del-old-1','a',NULL,'101','d-old-1','issues','issue.opened','accepted',0,${agoDate(60)},200,'{}',${Buffer.from('{"ok":true}')},1,'{}'),
          ('del-old-2','a',NULL,'101','d-old-2','issues','issue.opened','accepted',0,${agoDate(60)},200,'{}',${Buffer.from('{"ok":true}')},1,'{}'),
          ('del-fresh','a',NULL,'101','d-fresh','issues','issue.opened','accepted',0,${agoDate(6)},200,'{}',${Buffer.from('{"ok":true}')},1,'{}'),
          ('del-pend','a',NULL,'101','d-pend','issues','issue.opened','accepted',0,${agoDate(20)},200,'{}',${Buffer.from('{"ok":true}')},1,'{}'),
          ('del-proc','a',NULL,'101','d-proc','issues','issue.opened','accepted',0,${agoDate(20)},200,'{}',${Buffer.from('{"ok":true}')},1,'{}')`;

  // 2. dispatch_events across all retention buckets + active/protected guards.
  const insertEv = (id, repo, type, state, ageDays, threadKey = `${repo}:ev:${id}`) =>
    sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,summary,facts,options,thread_key,state,created_at,decided_at)
      VALUES(${id},${repo},${id},${type},'github',${id},'{}','[]',${threadKey},${state},${agoIso(ageDays)},${state === 'decided' || state === 'filtered' ? agoIso(ageDays) : null})`;
  await insertEv('sub-decided-8d', '101', 'subscription.check', 'decided', 8);
  await insertEv('sub-decided-6d', '101', 'subscription.check', 'decided', 6);
  await insertEv('filtered-8d', '101', 'issue.opened', 'filtered', 8);
  await insertEv('filtered-6d', '101', 'issue.opened', 'filtered', 6);
  await insertEv('core-decided-31d', '101', 'issue.opened', 'decided', 31);
  await insertEv('core-decided-29d', '101', 'issue.opened', 'decided', 29);
  await insertEv('core-decided-40d-running', '101', 'issue.opened', 'decided', 40);
  await insertEv('core-decided-40d-dormant', '101', 'pull_request.updated', 'decided', 40);
  await insertEv('core-decided-40d-ended', '101', 'issue.opened', 'decided', 40);
  await insertEv('pending-40d', '101', 'issue.opened', 'pending', 40, '101:event:subscription.check:live');
  await insertEv('dispatching-40d', '101', 'issue.opened', 'dispatching', 40);
  await insertEv('failed-40d', '101', 'issue.opened', 'failed', 40);
  await sql`INSERT INTO task_events(task_id,event_id,relation,created_at) VALUES
    ('t-running','core-decided-40d-running','continued',${agoIso(40)}),
    ('t-dormant-open','core-decided-40d-dormant','continued',${agoIso(40)}),
    ('t-ended','core-decided-40d-ended','created',${agoIso(40)})`;

  // 3. dispatch_failures (default 30d fallback when trajectory_days = null; keep active event's latest evidence_ref).
  await sql`UPDATE dispatch_events SET attempts = 2 WHERE id = 'pending-40d'`;
  await sql`INSERT INTO dispatch_failures(event_id,attempt,created_at,error,next_run_at,report) VALUES
    ('pending-40d',1,${agoIso(35)},'{"code":"err"}',0,0),
    ('pending-40d',2,${agoIso(31)},'{"code":"err"}',0,0),
    ('core-decided-31d',1,${agoIso(31)},'{"code":"err"}',0,0)`;

  // 4. dispatch_threads (default 30d fallback + legacy subscription.check shell threads).
  await sql`INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at) VALUES
    ('101:issue:old-31d','101','issue',100,'[]','old',NULL,${agoIso(31)}),
    ('101:issue:keep-29d','101','issue',101,'[]','keep',NULL,${agoIso(29)}),
    ('101:event:subscription.check:legacy-shell','101','event',NULL,'[]','shell',NULL,${agoIso(1)}),
    ('101:event:subscription.check:live','101','event',NULL,'[]','live',NULL,${agoIso(1)})`;

  // 5. webhook_inbox (terminal 3d, active protected).
  await sql`INSERT INTO webhook_inbox(delivery_record_id,queue_key,account_id,endpoint_id,repository_id,delivery_id,event,action,state,created_at,updated_at) VALUES
    ('del-old-1','repo:101','a','ep','101','d-old-1','issues','opened','completed',${agoMs(4)},${agoMs(4)}),
    ('del-old-2','repo:101','a','ep','101','d-old-2','issues','opened','failed',${agoMs(8)},${agoMs(8)}),
    ('del-fresh','repo:101','a','ep','101','d-fresh','issues','opened','completed',${agoMs(2)},${agoMs(2)}),
    ('del-pend','repo:101','a','ep','101','d-pend','issues','opened','pending',${agoMs(20)},${agoMs(20)}),
    ('del-proc','repo:101','a','ep','101','d-proc','issues','opened','processing',${agoMs(20)},${agoMs(20)})`;

  // 6. processed_deliveries (default 7d, protecting receipts still queued in webhook_inbox).
  await sql`INSERT INTO processed_deliveries(account_id,endpoint_id,delivery_id,created_at) VALUES
    ('a','ep','pd-8d',${agoDate(8)}),
    ('a','ep','pd-6d',${agoDate(6)}),
    ('a','ep','d-pend',${agoDate(20)}),
    ('a','ep','d-proc',${agoDate(20)})`;

  // Default retention settings have trajectory_days = null and webhook_payload_days = null.
  assert.equal(retentionSettings(store).trajectory_days, null);
  assert.equal(retentionSettings(store).webhook_payload_days, null);

  const historicalTables = ['tasks', 'task_history', 'deliveries', 'task_logs', 'task_tools', 'model_requests', 'role_run_events'];
  const historicalBefore = Object.fromEntries(await Promise.all(
    historicalTables.map(async table => [table, Number((await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`))[0].n)]),
  ));
  assert.ok(historicalBefore.tasks >= 3 && historicalBefore.task_history >= 1 && historicalBefore.deliveries === 5);

  const cleanup = new RetentionCleanup(store, undefined, { now: () => nowMs });
  t.after(() => cleanup.stop());
  const summary = await cleanup.run();

  assert.deepEqual(summary.dispatch_events, { count: 4, failed: 0 });
  assert.deepEqual(summary.dispatch_failures, { count: 2, failed: 0 });
  assert.deepEqual(summary.dispatch_threads, { count: 2, failed: 0 });
  assert.deepEqual(summary.webhook_inbox, { count: 2, failed: 0 });
  assert.deepEqual(summary.processed_deliveries, { count: 1, failed: 0 });

  const remainingEvents = (await sql`SELECT id FROM dispatch_events ORDER BY id`).map(r => r.id);
  assert.deepEqual(remainingEvents, [
    'core-decided-29d',
    'core-decided-40d-dormant',
    'core-decided-40d-running',
    'dispatching-40d',
    'failed-40d',
    'filtered-6d',
    'pending-40d',
    'sub-decided-6d',
  ]);
  assert.deepEqual((await sql`SELECT event_id, attempt FROM dispatch_failures ORDER BY event_id, attempt`).map(r => [r.event_id, r.attempt]), [
    ['pending-40d', 2],
  ]);
  assert.deepEqual((await sql`SELECT thread_key FROM dispatch_threads ORDER BY thread_key`).map(r => r.thread_key), [
    '101:event:subscription.check:live',
    '101:issue:keep-29d',
  ]);
  assert.deepEqual((await sql`SELECT delivery_record_id FROM webhook_inbox ORDER BY delivery_record_id`).map(r => r.delivery_record_id), [
    'del-fresh',
    'del-pend',
    'del-proc',
  ]);
  assert.deepEqual((await sql`SELECT delivery_id FROM processed_deliveries ORDER BY delivery_id`).map(r => r.delivery_id), [
    'd-pend',
    'd-proc',
    'pd-6d',
  ]);

  // Historical archive & ledger tables remain 100% untouched when trajectory_days / webhook_payload_days are null.
  for (const table of historicalTables) {
    const [{ n }] = await sql.unsafe(`SELECT count(*)::int AS n FROM ${table}`);
    assert.equal(n, historicalBefore[table], `historical table ${table} must not be pruned by default hot-table retention`);
  }

  // Respect shorter per-project trajectory_days (< 7d) while capping longer overrides (> 30d) at hot-table defaults.
  await insertEv('r101-sub-4d', '101', 'subscription.check', 'decided', 4);
  await insertEv('r101-core-4d', '101', 'issue.opened', 'decided', 4);
  await insertEv('r101-filt-4d', '101', 'issue.opened', 'filtered', 4);
  await insertEv('r102-sub-8d', '102', 'subscription.check', 'decided', 8);
  await insertEv('r102-core-31d', '102', 'issue.opened', 'decided', 31);
  await saveRetention(store, 'admin', { trajectory_days_by_project: { 101: 3, 102: 90 } });
  const second = await cleanup.run();
  assert.equal(second.dispatch_events.failed, 0);
  const leftIds = new Set((await sql`SELECT id FROM dispatch_events`).map(r => r.id));
  for (const gone of ['r101-sub-4d', 'r101-core-4d', 'r101-filt-4d', 'sub-decided-6d', 'filtered-6d', 'core-decided-29d', 'r102-sub-8d', 'r102-core-31d']) {
    assert.equal(leftIds.has(gone), false, `${gone} should have been pruned`);
  }
});

test('#432 retention preserves dispatch_threads with recent filtered/decided/failed events or open bot PRs and keeps >=90d consolidation runs under short trajectory_days', async t => {
  const { store } = await fixture(t);
  const nowMs = Date.parse('2026-12-26T00:00:00.000Z');
  const agoIso = days => new Date(nowMs - days * day).toISOString();
  const sql = store.pg.sql;

  // Production-like short trajectory_days = 14 (for bulky trajectory files).
  await saveRetention(store, 'admin', { trajectory_days: 14 });

  // 1. Seed dispatch_threads whose header updated_at is 25 days old (older than 14d), representing read-only / quiet headers.
  await task(store, 't-open-pr', '101', 'pr_opened', agoIso(25));
  await sql`UPDATE tasks SET object_number = 300 WHERE id = 't-open-pr'`;
  await seed(store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('101',301,'PR_301','9','101','bot/issue-300',?,'t-open-pr',1)", 'b'.repeat(40));
  await sql`INSERT INTO bot_pr_states(repository_id,number,state,updated_at) VALUES('101',301,'open',${agoIso(25)})`;

  await sql`INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at) VALUES
    ('101:issue:91','101','issue',91,'[]','stale header with fresh filtered event',NULL,${agoIso(25)}),
    ('101:issue:177','101','issue',177,'[]','stale header with recent decided event',NULL,${agoIso(25)}),
    ('101:issue:188','101','issue',188,'[]','stale header with failed event awaiting retry',NULL,${agoIso(25)}),
    ('101:issue:300','101','issue',300,'[]','stale header with dormant open bot PR','t-open-pr',${agoIso(25)}),
    ('101:issue:252','101','issue',252,'[]','truly stale thread past retention',NULL,${agoIso(25)})`;

  await sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,created_at,decided_at) VALUES
    ('ev-91-filt','101','ev-91-filt','issue.updated','github','issue',91,'filtered body refresh','{}','[]','filtered','101:issue:91',${agoIso(2)},${agoIso(2)}),
    ('ev-177-dec','101','ev-177-dec','issue.comment','github','issue',177,'recent decided','{}','[]','decided','101:issue:177',${agoIso(5)},${agoIso(5)}),
    ('ev-188-fail','101','ev-188-fail','issue.comment','github','issue',188,'failed awaiting retry','{}','[]','failed','101:issue:188',${agoIso(40)},NULL),
    ('ev-252-old','101','ev-252-old','issue.comment','github','issue',252,'old decided','{}','[]','decided','101:issue:252',${agoIso(25)},${agoIso(25)})`;

  // 2. Seed memory_consolidation_runs spanning 10d, 20d, 60d, 95d (both project and assistant scopes).
  for (const [runId, scopeKind, scopeId, ageDays] of [
    ['run-proj-10d', 'project', '101', 10],
    ['run-proj-20d', 'project', '101', 20],
    ['run-proj-60d', 'project', '101', 60],
    ['run-proj-95d', 'project', '101', 95],
    ['run-asst-45d', 'personal_assistant', 'u1', 45],
    ['run-asst-95d', 'personal_assistant', 'u1', 95],
  ]) {
    await sql`INSERT INTO memory_consolidation_runs(id,scope_kind,scope_id,logical_day,trigger,status,started_at,finished_at)
      VALUES(${runId},${scopeKind},${scopeId},${agoIso(ageDays).slice(0, 10)},'nightly','completed',${agoIso(ageDays)},${agoIso(ageDays)})`;
  }

  const cleanup = new RetentionCleanup(store, undefined, { now: () => nowMs });
  t.after(() => cleanup.stop());
  const summary = await cleanup.run();

  // Only truly stale thread #252 is pruned; #91, #177, #188, and open-PR #300 are all preserved!
  assert.deepEqual(summary.dispatch_threads, { count: 1, failed: 0 });
  assert.deepEqual(
    (await sql`SELECT thread_key FROM dispatch_threads ORDER BY thread_key`).map(r => r.thread_key),
    ['101:issue:177', '101:issue:188', '101:issue:300', '101:issue:91'],
  );

  // Under trajectory_days=14, consolidation runs <90d (including 20d, 45d, 60d) are preserved; only 95d runs are pruned.
  assert.deepEqual(summary.memory_consolidation_runs, { count: 2, failed: 0 });
  assert.deepEqual(
    (await sql`SELECT id FROM memory_consolidation_runs ORDER BY id`).map(r => r.id),
    ['run-asst-45d', 'run-proj-10d', 'run-proj-20d', 'run-proj-60d'],
  );

  // Longer configured trajectory_days=120 extends consolidation run retention to 120d.
  await saveRetention(store, 'admin', { trajectory_days: 120 });
  await sql`INSERT INTO memory_consolidation_runs(id,scope_kind,scope_id,logical_day,trigger,status,started_at,finished_at) VALUES
    ('run-proj-105d','project','101',${agoIso(105).slice(0, 10)},'nightly','completed',${agoIso(105)},${agoIso(105)}),
    ('run-proj-125d','project','101',${agoIso(125).slice(0, 10)},'nightly','completed',${agoIso(125)},${agoIso(125)})`;
  const second = await cleanup.run();
  assert.deepEqual(second.memory_consolidation_runs, { count: 1, failed: 0 });
  assert.ok((await sql`SELECT 1 FROM memory_consolidation_runs WHERE id='run-proj-105d'`).length === 1);
  assert.ok((await sql`SELECT 1 FROM memory_consolidation_runs WHERE id='run-proj-125d'`).length === 0);
});

test('#550 high-volume CI deliveries enforce tiered payload stripping and safe row pruning with reference guards and indexed plans', async t => {
  assert.equal(WEBHOOK_INBOX_RETENTION_DAYS, 3);
  assert.equal(PROCESSED_DELIVERIES_RETENTION_DAYS, 7);
  assert.equal(WEBHOOK_PRUNE_BATCH_SIZE, 2000);
  assert.equal(CI_DELIVERY_PAYLOAD_RETENTION_DAYS, 3);
  assert.equal(CI_DELIVERY_ROW_RETENTION_DAYS, 7);
  assert.deepEqual([...CI_DELIVERY_EVENTS], ['check_run', 'workflow_job', 'workflow_run', 'check_suite']);
  assert.deepEqual(resolveCiDeliveryRetentionFromEnv({}), { payloadDays: 3, rowDays: 7 });
  assert.deepEqual(resolveCiDeliveryRetentionFromEnv({ BOT_CI_DELIVERY_PAYLOAD_DAYS: '0', BOT_CI_DELIVERY_RETENTION_DAYS: '0' }), { payloadDays: null, rowDays: null });
  assert.deepEqual(resolveCiDeliveryRetentionFromEnv({ BOT_CI_DELIVERY_PAYLOAD_DAYS: '2', BOT_CI_DELIVERY_RETENTION_DAYS: '10' }), { payloadDays: 2, rowDays: 10 });
  assert.throws(() => resolveCiDeliveryRetentionFromEnv({ BOT_CI_DELIVERY_PAYLOAD_DAYS: '-1' }));
  assert.throws(() => resolveCiDeliveryRetentionFromEnv({ BOT_CI_DELIVERY_RETENTION_DAYS: '3651' }));

  const { store } = await fixture(t);
  const nowMs = Date.parse('2026-12-30T12:00:00.000Z');
  const agoDate = days => new Date(nowMs - days * day);
  const agoIso = days => agoDate(days).toISOString();
  const agoMs = days => nowMs - days * day;
  const sql = store.pg.sql;

  const insertFileDelivery = async (key, event, ageDays, payloadObj) => {
    const body = Buffer.from(JSON.stringify(payloadObj));
    const stored = await writeDeliveryBody(store, '101', key, body);
    await seed(store, `INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response,
      payload_ref,payload_sha256,payload_bytes,payload_summary) VALUES(?,'a',NULL,'101',?,?,?, 'accepted',0,?,200,'{}',x'',1,'{}',?,?,?,?)`,
      key, 'gh-' + key, event, event + '.completed', agoIso(ageDays), stored.ref, stored.sha256, stored.bytes, deliverySummary(body));
    return { ...stored, path: join(store.webhookBodiesDir, stored.ref) };
  };
  const bigBody = tag => ({ action: 'completed', repository: { id: 101, full_name: 'fixture/project-101' }, check_run: { id: 1, status: 'completed', conclusion: 'success' }, pad: tag + 'x'.repeat(3000) });

  // Core business deliveries (20d old): MUST stay intact when webhook_payload_days is null.
  const coreIssue = await insertFileDelivery('core-issue-20d', 'issues', 20, { action: 'opened', repository: { full_name: 'fixture/project-101' }, pad: 'c'.repeat(3000) });
  const corePr = await insertFileDelivery('core-pr-20d', 'pull_request', 20, { action: 'opened', repository: { full_name: 'fixture/project-101' }, pad: 'p'.repeat(3000) });

  // CI deliveries across all age bands & reference protection cases:
  const ciFresh1d = await insertFileDelivery('ci-fresh-1d', 'check_run', 1, bigBody('fresh'));
  const ciStrip4d = await insertFileDelivery('ci-strip-4d', 'workflow_job', 4, bigBody('strip4d'));
  const ciStrip4dPending = await insertFileDelivery('ci-strip-4d-pending', 'workflow_run', 4, bigBody('strip4dpend'));
  const ciPrune9dFile = await insertFileDelivery('ci-prune-9d-file', 'check_run', 9, bigBody('prune9dfile'));
  const ciPrune9dSuite = await insertFileDelivery('ci-prune-9d-suite', 'check_suite', 9, bigBody('prune9dsuite'));
  const ciPrune9dPending = await insertFileDelivery('ci-prune-9d-pending', 'workflow_job', 9, bigBody('prune9dpend'));
  const ciPrune9dDispatch = await insertFileDelivery('ci-prune-9d-dispatch', 'workflow_run', 9, bigBody('prune9ddisp'));
  const ciPrune9dTask = await insertFileDelivery('ci-prune-9d-task', 'check_run', 9, bigBody('prune9dtask'));
  // Inline CI delivery aged 9d with no external file:
  const inlineText = JSON.stringify({ action: 'completed', check_run: { id: 99, status: 'completed' } });
  await seed(store, `INSERT INTO deliveries(id,account_id,endpoint_id,repository_id,delivery_id,event,route,status,duplicate,received_at,http_status,request_headers,payload,body_complete,response)
    VALUES('ci-prune-9d-inline','a',NULL,'101','gh-inline','check_run','check_run.completed','accepted',0,?,200,'{}',?,1,'{}')`,
    agoIso(9), Buffer.from(inlineText));

  // Pending webhook_inbox rows protecting ci-strip-4d-pending and ci-prune-9d-pending:
  await sql`INSERT INTO webhook_inbox(delivery_record_id,queue_key,account_id,endpoint_id,repository_id,delivery_id,event,action,state,created_at,updated_at) VALUES
    ('ci-strip-4d-pending','repo:101:ci','a','ep','101','gh-ci-strip-4d-pending','workflow_run','completed','pending',${agoMs(4)},${agoMs(4)}),
    ('ci-prune-9d-pending','repo:101:ci','a','ep','101','gh-ci-prune-9d-pending','workflow_job','completed','processing',${agoMs(9)},${agoMs(9)})`;

  // Active dispatch_events row referencing ci-prune-9d-dispatch via $dispatchDelivery:
  const dispatchStored = await storeDispatchPayloads(
    store,
    '101',
    'ci-prune-9d-dispatch',
    [{ id: 'opt1', title: 'opt1', work: 'reply', spec: { type: 'generic', number: 1, delivery: 'ci-prune-9d-dispatch', input: bigBody('prune9ddisp') } }],
    null,
    bigBody('prune9ddisp'),
  );
  await sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,delivery_id,summary,facts,options,merge,state,thread_key,created_at)
    VALUES('ev-ci-9d','101','ev-ci-9d','actions.failed','github','workflow',1,'ci-prune-9d-dispatch','ci fail','{}',${dispatchStored.options},${dispatchStored.merge},'pending','101:workflow:1',${agoIso(9)})`;

  // Task referencing ci-prune-9d-task via tasks.source_delivery_id:
  await seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,source_delivery_id,updated_at,created_at)
    VALUES('task-from-ci','101','actions.failures','succeeded','ci task',1,'ci-prune-9d-task',?,?)`, agoIso(9), agoIso(9));

  // Verify default webhook_payload_days is null, yet CI tiered retention still runs automatically.
  assert.equal(retentionSettings(store).webhook_payload_days, null);
  const cleanup = new RetentionCleanup(store, undefined, { now: () => nowMs, batch: 2 });
  t.after(() => cleanup.stop());
  const pass1 = await cleanup.run();

  // 1. Unreferenced 9d CI deliveries (file + suite + inline) were deleted directly, and their body files unlinked!
  assert.equal(pass1.ci_deliveries_pruned.failed, 0);
  assert.equal(pass1.ci_deliveries_pruned.count, 3);
  assert.equal(pass1.ci_deliveries_pruned.bytes, ciPrune9dFile.bytes + ciPrune9dSuite.bytes + Buffer.byteLength(inlineText));
  for (const goneId of ['ci-prune-9d-file', 'ci-prune-9d-suite', 'ci-prune-9d-inline']) {
    assert.equal(copyGet(store, 'SELECT count(*) n FROM deliveries WHERE id=?', goneId).n, 0, `${goneId} must be pruned`);
  }
  assert.equal(existsSync(ciPrune9dFile.path), false);
  assert.equal(existsSync(ciPrune9dSuite.path), false);

  // 2. 4d unreferenced CI delivery + 9d dispatch-referenced + 9d task-referenced had payloads stripped (with archival blob for dispatch)!
  assert.equal(pass1.deliveries.failed, 0);
  assert.equal(pass1.deliveries.count, 3);
  assert.equal(existsSync(ciStrip4d.path), false);
  assert.equal(existsSync(ciPrune9dDispatch.path), false);
  assert.equal(existsSync(ciPrune9dTask.path), false);
  const stripped4d = copyGet(store, "SELECT * FROM deliveries WHERE id='ci-strip-4d'");
  assert.ok(stripped4d && stripped4d.payload_removed_at && stripped4d.payload_ref === null && stripped4d.payload_sha256 === ciStrip4d.sha256);
  // dispatchPayloads still restores the archived CI delivery payload cleanly after body stripping!
  const evRow = copyGet(store, "SELECT * FROM dispatch_events WHERE id='ev-ci-9d'");
  const dp = dispatchPayloads(store, evRow);
  await dp.load();
  assert.equal(dp.options()[0].spec.input.pad, bigBody('prune9ddisp').pad);

  // 3. Fresh 1d CI delivery, pending inbox CI deliveries, and 20d core business deliveries stayed 100% intact!
  for (const [keptId, fileInfo] of [
    ['ci-fresh-1d', ciFresh1d],
    ['ci-strip-4d-pending', ciStrip4dPending],
    ['ci-prune-9d-pending', ciPrune9dPending],
    ['core-issue-20d', coreIssue],
    ['core-pr-20d', corePr],
  ]) {
    const r = copyGet(store, 'SELECT payload_ref, payload_removed_at FROM deliveries WHERE id=?', keptId);
    assert.ok(r && r.payload_ref && r.payload_removed_at === null, `${keptId} payload must remain intact`);
    assert.equal(existsSync(fileInfo.path), true, `${keptId} body file must remain on disk`);
  }
  // Task-referenced CI delivery stays protected and does NOT pollute ci_deliveries_prune_skipped.
  assert.equal(copyGet(store, "SELECT count(*) n FROM deliveries WHERE id='ci-prune-9d-task'").n, 1);
  assert.ok(!cleanup.state().ci_deliveries_prune_skipped.includes('ci-prune-9d-task'));
  assert.ok(cleanup.state().ci_deliveries_prune_skipped.includes('ci-prune-9d-pending'));
  assert.ok(cleanup.state().ci_deliveries_prune_skipped.includes('ci-prune-9d-dispatch'));

  // 4. Release pending inbox + dispatch_events references -> next pass revisits skipped sets and cleans them up!
  await sql`UPDATE webhook_inbox SET state='completed', updated_at=${agoMs(1)} WHERE delivery_record_id IN ('ci-strip-4d-pending','ci-prune-9d-pending')`;
  await sql`DELETE FROM dispatch_events WHERE id='ev-ci-9d'`;
  const pass2 = await cleanup.run();
  assert.equal(pass2.ci_deliveries_pruned.count, 2, 'released pending + dispatch CI rows must be pruned on next pass');
  assert.equal(pass2.ci_deliveries_pruned.failed, 0);
  assert.equal(copyGet(store, "SELECT count(*) n FROM deliveries WHERE id='ci-prune-9d-pending'").n, 0);
  assert.equal(copyGet(store, "SELECT count(*) n FROM deliveries WHERE id='ci-prune-9d-dispatch'").n, 0);
  assert.equal(existsSync(ciPrune9dPending.path), false);
  assert.equal(pass2.deliveries.count, 1, 'released 4d pending CI row payload must be stripped on next pass');
  assert.equal(existsSync(ciStrip4dPending.path), false);
  assert.equal(copyGet(store, "SELECT count(*) n FROM deliveries WHERE id='ci-prune-9d-task'").n, 1, 'task-referenced CI row remains protected');
  assert.equal(copyGet(store, "SELECT count(*) n FROM deliveries WHERE id IN ('core-issue-20d','core-pr-20d')").n, 2, 'core deliveries remain protected');
  assert.deepEqual(cleanup.state().ci_deliveries_prune_skipped, []);
  assert.deepEqual(cleanup.state().ci_deliveries_skipped, []);

  // 5. EXPLAIN plan verification: cursor scan uses delivery_time with zero Sort, and guarded DELETE uses indexes with zero Seq Scan.
  const scanPlan = await pgPlan(
    store,
    `SELECT id, event, status, to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS received_at_iso
     FROM deliveries WHERE received_at < $1 AND (received_at, id) > ($2::timestamptz, $3) ORDER BY received_at, id LIMIT $4`,
  );
  assert.match(scanPlan, /delivery_time/, scanPlan);
  assert.doesNotMatch(scanPlan, /Sort/, scanPlan);
  assert.doesNotMatch(scanPlan, /Seq Scan on deliveries/, scanPlan);

  const deletePlan = await pgPlan(
    store,
    `DELETE FROM deliveries d
     WHERE d.id = ANY($1::text[])
       AND d.event = ANY($2::text[])
       AND d.status = 'accepted'
       AND d.received_at < $3
       AND NOT EXISTS (SELECT 1 FROM webhook_inbox w WHERE w.delivery_record_id = d.id AND w.state IN ('pending', 'processing'))
       AND NOT EXISTS (SELECT 1 FROM dispatch_events e WHERE e.delivery_id = d.id)
       AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.source_delivery_id = d.id)`,
  );
  assert.doesNotMatch(deletePlan, /Seq Scan/, deletePlan);
});

test('#550 CI delivery pruning and payload stripping never leak skipped rows when exceeding the 10,000-entry retry cap', async t => {
  const { store } = await fixture(t);
  const baseMs = Date.parse('2026-12-30T12:00:00.000Z');
  let nowMs = baseMs;
  const sql = store.pg.sql;

  // 1. Real >10,000-row regression test (exact reviewer scenario): 10,500 workflow_run deliveries aged 9d
  // referenced by decided dispatch_events (retained 30d), plus 50 newer unreferenced check_run deliveries aged 8d.
  const aged9d = new Date(baseMs - 9 * day);
  const aged8d = new Date(baseMs - 8 * day);
  // Nine-day-old deliveries normally lost their bodies after day three. Keep 401 live across
  // the retry boundary for two full 200-row body batches and a tail. All 10,500 rows still
  // exercise the real pruning cap, without separately archiving each historical body.
  const body = Buffer.from('{}'), digest = createHash('sha256').update(body).digest('hex');
  const strippedAt = new Date(baseMs - 4 * day);
  await sql`INSERT INTO deliveries(id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers, payload, body_complete, response, payload_sha256, payload_bytes, payload_removed_at)
    SELECT 'ci-ref-' || lpad(n::text, 6, '0'), 'a', NULL, '101', 'gh-ci-ref-' || n, 'workflow_run', 'workflow_run.completed', 'accepted', 0,
      ${aged9d}::timestamptz + (n || ' milliseconds')::interval, 200, '{}',
      CASE WHEN live THEN ${body}::bytea ELSE ''::bytea END, 1, '{}', ${digest}, ${body.length},
      CASE WHEN live THEN NULL ELSE ${strippedAt}::timestamptz END
    FROM (SELECT n, n BETWEEN 9800 AND 10200 AS live FROM generate_series(1, 10500) n) fixture_rows`;
  await sql`INSERT INTO dispatch_events(id, repository_id, event_key, type, source, object_type, object_number, delivery_id, summary, facts, options, merge, state, thread_key, created_at, decided_at)
    SELECT 'ev-ref-' || lpad(n::text, 6, '0'), '101', 'ev-ref-' || n, 'actions.failed', 'github', 'workflow', n, 'ci-ref-' || lpad(n::text, 6, '0'),
      'ci fail', '{}', '[]', NULL, 'decided', '101:workflow:' || n,
      ${aged9d}::timestamptz + (n || ' milliseconds')::interval, ${aged9d}::timestamptz + (n || ' milliseconds')::interval
    FROM generate_series(1, 10500) n`;
  await sql`INSERT INTO deliveries(id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers, payload, body_complete, response)
    SELECT 'ci-free-' || lpad(n::text, 4, '0'), 'a', NULL, '101', 'gh-ci-free-' || n, 'check_run', 'check_run.completed', 'accepted', 0,
      ${aged8d}::timestamptz + (n || ' milliseconds')::interval, 200, '{}', ${Buffer.from('{}')}, 1, '{}'
    FROM generate_series(1, 50) n`;

  const cleanup = new RetentionCleanup(store, undefined, { now: () => nowMs });
  t.after(() => cleanup.stop());

  // Pass 1 (day 9): all 10,500 referenced rows stay protected (10,000 tracked in skipped, cursor frozen before #10,001),
  // while all 50 trailing unreferenced rows behind them are STILL deleted immediately in Pass 1!
  const pass1 = await cleanup.run();
  assert.equal(pass1.ci_deliveries_pruned.failed, 0);
  assert.equal(pass1.ci_deliveries_pruned.count, 50, 'trailing unreferenced CI rows must still be pruned despite skipped cap saturation');
  assert.equal(cleanup.state().ci_deliveries_prune_skipped.length, 10_000);
  assert.equal(cleanup.state().ci_deliveries_prune_after[1], 'ci-ref-010000', 'persisted cursor must freeze strictly before the first untracked row');
  assert.equal(Number((await sql`SELECT count(*) AS n FROM deliveries`)[0].n), 10_500);
  assert.equal(pass1.deliveries.failed, 0);
  assert.equal(pass1.deliveries.count, 401);
  assert.equal(pass1.deliveries.bytes, 401 * body.length);
  const [stripped] = await sql`SELECT count(*) AS n FROM deliveries
    WHERE octet_length(payload) = 0 AND payload_sha256 = ${digest} AND payload_bytes = ${body.length}
      AND payload_removed_at = CASE WHEN id BETWEEN 'ci-ref-009800' AND 'ci-ref-010200'
        THEN ${new Date(baseMs)}::timestamptz ELSE ${strippedAt}::timestamptz END`;
  assert.equal(Number(stripped.n), 10_500, 'only the live bodies should receive a new removal timestamp');

  // Move clock +40 days forward so decided dispatch_events expire (>30d), then run Pass 2:
  // all 10,000 tracked skipped rows AND the 500 overflow rows beyond the frozen cursor must be pruned with ZERO leaks!
  nowMs = baseMs + 40 * day;
  const pass2 = await cleanup.run();
  assert.equal(pass2.dispatch_events.count, 10_500);
  assert.equal(pass2.ci_deliveries_pruned.failed, 0);
  assert.equal(pass2.ci_deliveries_pruned.count, 10_500, 'all 10,500 previously referenced CI rows must be deleted once references expire');
  assert.equal(Number((await sql`SELECT count(*) AS n FROM deliveries`)[0].n), 0, 'zero CI rows may be leaked past the 10,000 skipped cap');
  assert.deepEqual(cleanup.state().ci_deliveries_prune_skipped, []);

  // 2. Verify CI payload-stripping pass also freezes its persisted cursor on skippedLimit overflow (zero leaked payloads).
  const stripBaseMs = nowMs;
  const aged4d = new Date(stripBaseMs - 4 * day);
  for (let i = 1; i <= 5; i++) {
    const id = `ci-strip-ovf-${i}`;
    await sql`INSERT INTO deliveries(id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers, payload, body_complete, response)
      VALUES (${id}, 'a', NULL, '101', ${'gh-' + id}, 'check_run', 'check_run.completed', 'accepted', 0, ${new Date(aged4d.getTime() + i * 1000)}, 200, '{}', ${Buffer.from('{"check_run":1}')}, 1, '{}')`;
    await sql`INSERT INTO webhook_inbox(delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, created_at, updated_at)
      VALUES (${id}, 'repo:101:ci', 'a', 'ep', '101', ${'gh-' + id}, 'check_run', 'completed', 'pending', ${aged4d.getTime()}, ${aged4d.getTime()})`;
  }
  await sql`INSERT INTO deliveries(id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers, payload, body_complete, response)
    VALUES ('ci-strip-ovf-free', 'a', NULL, '101', 'gh-ci-strip-ovf-free', 'check_run', 'check_run.completed', 'accepted', 0, ${new Date(aged4d.getTime() + 10_000)}, 200, '{}', ${Buffer.from('{"check_run":99}')}, 1, '{}')`;

  const stripCleanup = new RetentionCleanup(store, undefined, { now: () => stripBaseMs, batch: 2, skippedLimit: 3, ciDeliveryRowDays: null });
  t.after(() => stripCleanup.stop());
  const stripPass1 = await stripCleanup.run();
  assert.equal(stripPass1.deliveries.count, 1, 'unreferenced trailing CI payload must still be stripped');
  assert.equal(stripCleanup.state().ci_deliveries_skipped.length, 3);
  assert.equal(stripCleanup.state().ci_deliveries_after[1], 'ci-strip-ovf-3');

  // Release all 5 pending inbox rows -> Pass 2 strips all 5 (3 tracked + 2 overflow) with zero leaked bodies.
  await sql`UPDATE webhook_inbox SET state='completed', updated_at=${stripBaseMs} WHERE delivery_record_id LIKE 'ci-strip-ovf-%'`;
  const stripPass2 = await stripCleanup.run();
  assert.equal(stripPass2.deliveries.count, 5);
  assert.equal(Number((await sql`SELECT count(*) AS n FROM deliveries WHERE id LIKE 'ci-strip-ovf-%' AND payload_removed_at IS NULL`)[0].n), 0);
  assert.deepEqual(stripCleanup.state().ci_deliveries_skipped, []);
});
