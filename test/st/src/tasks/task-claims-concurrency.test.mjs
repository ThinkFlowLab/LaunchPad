import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { claimQueuedTask } from '../../../../dist/tasks/priority.js';
import { engineInstance, orphanedOwners } from '../../../../dist/tasks/repo/claims.js';
import { appendHistory } from '../../../../dist/tasks/repo/history.js';
import { updateTask } from '../../../../dist/tasks/repo/tasks.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

// The task engine's concurrency in PostgreSQL (design/postgresql W2 §5): what several transactions, or two control plane
// processes on one database, may do at the same time.
const kinds = ['task.request'];

async function project(t, path = ':memory:') {
  const store = await openStore(path, Buffer.alloc(32, 7));
  t.after(() => store.closeAsync());
  await seed(store, "INSERT OR IGNORE INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT OR IGNORE INTO repositories VALUES('r','fixture/repo','o','a')");
  return store;
}
const queue = (store, ...ids) => seed(store, `INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at) VALUES
  ${ids.map(() => "(?,'r','task.request','queued',?,'{}','now','now')").join(',')}`, ...ids.flatMap(id => [id, id]));
const running = async store => (await store.pg.sql`SELECT count(*)::int AS n FROM task_claims c JOIN tasks t ON t.id = c.task_id WHERE t.status = 'running'`)[0].n;

test('claims racing for one project never pass its concurrency limit', async t => {
  const store = await project(t);
  await queue(store, 'q1', 'q2', 'q3', 'q4', 'q5', 'q6');
  // More claims at once than the pool has connections: each waits for the project's lock, counts, then claims.
  const claimed = (await Promise.all(Array.from({ length: 6 }, () => claimQueuedTask(store, 'r', kinds, 2)))).filter(Boolean);
  assert.equal(claimed.length, 2);
  assert.equal(new Set(claimed.map(task => task.id)).size, 2);
  assert.equal(await running(store), 2);
  // The copies follow every commit.
  assert.equal(copyGet(store, "SELECT count(*) AS n FROM task_claims").n, 2);
});

test('a second control plane neither revokes the claims of a live one nor misses those of one that is gone', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'task-claims-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'control.sqlite'), first = await project(t, path), second = await openStore(path, Buffer.alloc(32, 7));
  t.after(() => second.closeAsync());
  await engineInstance(first).start(first.pg);
  await engineInstance(second).start(second.pg);
  await queue(first, 'held');
  const task = await claimQueuedTask(first, 'r', kinds, 2);
  const [{ owner }] = await first.pg.sql`SELECT owner FROM task_claims WHERE task_id = ${task.id}`;
  assert.equal(owner, engineInstance(first).id);
  assert.deepEqual(await orphanedOwners(second, [owner, engineInstance(second).id]), []);
  // The first process ends: its session lock goes with it, and its claims are orphans to whoever looks next.
  await engineInstance(first).stop();
  assert.deepEqual(await orphanedOwners(second, [owner]), [owner]);
  await engineInstance(second).stop();
});

test('a preemption and the victim\'s own write race on the claim token: the victim is never both finished and preempted', async t => {
  const store = await project(t);
  await queue(store, 'victim');
  const victim = await claimQueuedTask(store, 'r', kinds, 1);
  await seed(store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-v','victim','role',1,1,?,'running','{}','{}','dev','pi')",
    new Date(Date.now() - 30 * 60_000).toISOString());
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,priority,created_at,updated_at) VALUES('urgent','r','task.request','queued','urgent','{}','P0','now','now')");
  const [preempting, finished] = await Promise.all([
    await claimQueuedTask(store, 'r', kinds, 1, Date.now(), [], true),
    updateTask(store, 'victim', { status: 'succeeded' }, sql => sql`claim_token = ${victim.claim_token}`),
  ]);
  // A victim that finished first frees its slot, which the urgent task may then take without preempting anyone.
  const [row] = await store.pg.sql`SELECT status, error_code FROM tasks WHERE id = 'victim'`;
  if (finished) assert.deepEqual({ ...row }, { status: 'succeeded', error_code: null });
  else {
    assert.equal(preempting?.id, 'urgent');
    assert.deepEqual({ ...row }, { status: 'queued', error_code: 'preempted_by_priority' });
  }
  assert.ok(await running(store) <= 1);
});

test('a task\'s timeline becomes visible in id order, so a reader following its cursor never skips a row', async t => {
  const store = await project(t);
  await queue(store, 'timeline');
  let release;
  const held = new Promise(resolve => release = resolve);
  const first = store.pg.transaction(async () => { const id = await appendHistory(store, 'timeline', 'note', '{"n":1}'); await held; return id; });
  await sleep(50);
  let secondDone = false;
  const second = store.pg.transaction(() => appendHistory(store, 'timeline', 'note', '{"n":2}')).finally(() => { secondDone = true; });
  await sleep(200);
  // The second append waits for the first to commit, so no later id can be read before an earlier one.
  assert.equal(secondDone, false);
  assert.deepEqual([...await store.pg.sql`SELECT id FROM task_history WHERE task_id = 'timeline' AND type = 'note'`], []);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.ok(a < b);
  assert.deepEqual((await store.pg.sql`SELECT data FROM task_history WHERE task_id = 'timeline' AND type = 'note' ORDER BY id`).map(row => row.data), ['{"n":1}', '{"n":2}']);
});

test('owner acquisition can retry before running but cannot resume after losing its session', async () => {
  const instance = engineInstance({}), events = [];
  const db = { ownerSession(onclose) {
    const initial = events.length === 0;
    const session = async () => { if (initial) throw new Error('acquisition failed'); };
    session.end = async () => { events.push('closed'); onclose(); };
    db.disconnect = onclose;
    return session;
  } };
  await assert.rejects(instance.start(db), /acquisition failed/);
  assert.deepEqual(events, ['closed']);
  await instance.start(db, () => events.push('lost'));
  db.disconnect();
  await assert.rejects(instance.start(db), /engine_owner_lock_lost/);
  await instance.stop();
  assert.deepEqual(events, ['closed', 'lost', 'closed']);
});
