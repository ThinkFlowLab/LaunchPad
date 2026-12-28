import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../../../../dist/db/database.js';
import { applyDecision, recordEvent } from '../../../../dist/dispatch/store.js';
import { claimDispatchEvent } from '../../../../dist/dispatch/repo.js';
import { Store } from '../../../../dist/storage/database.js';
import { configureDispatch, Dispatcher } from '../../../../dist/dispatch/worker.js';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { readReviewUpdates, insertReviewUpdate } from '../../../../dist/storage/dispatch-payloads.js';
import { consumePendingTaskUpdates } from '../../../../dist/review/bot-pr-wake.js';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { seed, storeDatabaseUrl } from '../../../fixtures/store.mjs';

configureDispatch(null);

const ignore = { decision: 'ignore', option_ids: [], reason: 'Covered already' };
const offer = (key, number) => ({
  repositoryId: '101', key, type: 'issue.opened', source: 'github', summary: key, facts: {},
  object: { type: 'issue', number },
  options: [{ id: 'review', work: 'review.issue', title: 'Review', spec: { type: 'generic' } }],
});
const columns = (rows, name) => rows.map(row => row[name]);
const eventState = async (store, key) => (await store.pg.sql`SELECT state FROM dispatch_events WHERE event_key=${key}`)[0]?.state;

async function fixture(t) {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101');
  await admin('/api/repositories/101/policy', 'PATCH', { review_enabled: true });
  const peer = new Database({ url: storeDatabaseUrl(h.database), applicationName: 'dispatch-peer' });
  t.after(() => peer.close());
  return { h, store: h.store, peer };
}

test('two connections claim different objects while a locked or delayed event blocks its own successors', async t => {
  const { h, store, peer } = await fixture(t);
  for (const [key, n] of [['first', 5], ['later', 5], ['parallel', 6]]) await recordEvent(store, offer(key, n));
  for (const key of ['first', 'later', 'parallel']) assert.equal(await eventState(store, key), 'pending');
  // Older configurations may have pinned the same raw object to another thread.
  await peer.sql`UPDATE dispatch_events SET thread_key='101:alternate:5' WHERE event_key='later'`;
  await peer.transaction(async sql => {
    await sql`SELECT 1 FROM dispatch_events WHERE event_key='first' FOR UPDATE`;
    const parallel = await claimDispatchEvent(store);
    assert.equal(parallel?.event_key, 'parallel');
    await applyDecision(store, parallel, ignore, parallel.lease);
    assert.equal(await claimDispatchEvent(store), undefined);
  });
  await peer.sql`UPDATE dispatch_events SET next_run_at=${Date.now() + 60_000} WHERE event_key='first'`;
  assert.equal(await claimDispatchEvent(store), undefined);
  await peer.sql`UPDATE dispatch_events SET next_run_at=0 WHERE event_key='first'`;
  const competing = await Store.open(h.database, h.key, { database: peer, readWorkers: 0 });
  let first;
  try {
    const claims = await Promise.all([claimDispatchEvent(store), claimDispatchEvent(competing)]);
    assert.equal(claims.filter(Boolean).length, 1);
    first = claims.find(Boolean);
  } finally { await competing.closeAsync(); }
  assert.equal(first?.event_key, 'first');
  await peer.sql`UPDATE dispatch_events SET lease_until=0 WHERE id=${first.id}`;
  await assert.rejects(applyDecision(store, first, ignore, first.lease), { code: 'dispatch_lease_lost' });
  const replacement = await claimDispatchEvent(store);
  assert.equal(replacement.id, first.id);
  assert.notEqual(replacement.lease, first.lease);
  assert.equal(await claimDispatchEvent(store), undefined);
  await applyDecision(store, replacement, ignore, replacement.lease);
  await assert.rejects(applyDecision(store, first, ignore, first.lease), { code: 'dispatch_lease_lost' });
  assert.equal((await claimDispatchEvent(store)).event_key, 'later');
});

test('a failed decision rolls back task creation, review updates and thread turns, and a committed decision replays', async t => {
  const { store, peer } = await fixture(t);
  const [created, continued] = [{ ...offer('create', 5) }, {
    ...offer('continue', 5), type: 'issue.updated',
    merge: { key: 'same-review', data: { reason: 'comment', comment: { body: 'Please extend this.' } }, trigger: { reason: 'comment' }, kinds: ['review.issue'] },
  }];
  const failDecision = () => peer.sql.unsafe(`
    CREATE OR REPLACE FUNCTION test_reject_decision() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'decision failure injected'; END $$;
    CREATE TRIGGER test_reject_decision BEFORE UPDATE OF decision ON dispatch_events
    FOR EACH ROW EXECUTE FUNCTION test_reject_decision();`);
  const clearFailure = () => peer.sql`DROP TRIGGER test_reject_decision ON dispatch_events`;
  const create = { decision: 'create', option_ids: ['review'], reason: 'Review the issue' };
  await recordEvent(store, created);
  const event = await claimDispatchEvent(store);
  await failDecision();
  await assert.rejects(applyDecision(store, event, create, event.lease), /decision failure injected/);
  assert.equal((await peer.sql`SELECT id FROM tasks`).length, 0);
  assert.equal((await peer.sql`SELECT event_id FROM task_events`).length, 0);
  assert.equal((await peer.sql`SELECT thread_key FROM dispatch_threads`).length, 0);
  assert.equal(await eventState(store, 'create'), 'dispatching');
  await clearFailure();
  const result = await applyDecision(store, event, create, event.lease);
  assert.equal(result.created.length, 1);
  assert.deepEqual(await applyDecision(store, event, ignore, event.lease), result);
  const taskId = result.created[0];
  await recordEvent(store, continued);
  const next = await claimDispatchEvent(store);
  const join = { decision: 'continue', option_ids: ['continue:' + taskId], reason: 'Same issue' };
  await failDecision();
  await assert.rejects(applyDecision(store, next, join, next.lease), /decision failure injected/);
  assert.equal((await readReviewUpdates(store, taskId)).length, 0);
  assert.deepEqual(columns(await peer.sql`SELECT relation FROM task_events WHERE task_id=${taskId}`, 'relation'), ['created']);
  await clearFailure();
  assert.deepEqual((await applyDecision(store, next, join, next.lease)).continued, [taskId]);
  assert.deepEqual(columns(await readReviewUpdates(store, taskId), 'event_key'), ['same-review']);
  assert.equal((await peer.sql`SELECT json_array_length(messages::json) AS n FROM dispatch_threads`)[0].n, 2);
});

test('an append waiting on the task lock allocates its review id only after the earlier transaction', async t => {
  const { store, peer } = await fixture(t);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES('review','101','task.request','running','Review')");
  let second;
  await store.pg.transaction(async () => {
    await insertReviewUpdate(store, 'review', '101', 'first', { reason: 'first' });
    second = store.pg.outside(() => store.pg.sql`SELECT pg_backend_pid() AS pid`.then(() =>
      insertReviewUpdate(store, 'review', '101', 'second', { reason: 'second' })));
    // A separate connection cannot see the uncommitted first append.
    assert.equal((await peer.sql`SELECT id FROM review_updates`).length, 0);
    assert.deepEqual(await consumePendingTaskUpdates(store, 'review'), [{ reason: 'first' }]);
  });
  await second;
  assert.deepEqual(await consumePendingTaskUpdates(store, 'review'), [{ reason: 'second' }]);
  assert.deepEqual(await consumePendingTaskUpdates(store, 'review'), []);
  const rows = await readReviewUpdates(store, 'review');
  assert.deepEqual(columns(rows, 'event_key'), ['first', 'second']);
  assert.equal((await peer.sql`SELECT review_update_cursor FROM tasks WHERE id='review'`)[0].review_update_cursor, rows[1].id);
});

test('a scheduled check event commits with its occurrence: a rollback leaves none, and one recorded again stays one', async t => {
  const { h, peer } = await fixture(t);
  const input = { ...offer('101:schedule.due:occ-1', 5), source: 'schedule', type: 'schedule.due', facts: { occurrence_id: 'occ-1' } };
  await assert.rejects(h.store.pg.transaction(async () => {
    await recordEvent(h.store, input, true);
    throw new Error('rolled back');
  }), /rolled back/);
  assert.equal(await eventState(h.store, input.key), undefined);
  await h.store.pg.transaction(() => recordEvent(h.store, input, true));
  // A restarted worker that runs the occurrence's transaction again finds the event there.
  await h.stop(); await h.start();
  await h.store.pg.transaction(() => recordEvent(h.store, input, true));
  assert.equal((await peer.sql`SELECT count(*) AS n FROM dispatch_events WHERE event_key=${input.key}`)[0].n, 1);
});

test('background wakes triggered inside pg.transaction detach AsyncLocalStorage and never fail with UNSAFE_TRANSACTION', async t => {
  const { store } = await fixture(t);
  const errors = [];
  const origError = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  t.after(() => { console.error = origError; });

  const deciderSawInTransaction = [];
  const engine = new TaskEngine(store, { call: async () => null });
  await engine.rules.imported;
  t.after(() => engine.close());
  const dispatcher = new Dispatcher(store, async s => {
    deciderSawInTransaction.push(s.pg.inTransaction);
    await s.pg.sql`SELECT 1`;
    return ignore;
  }, () => engine.scheduleTick(), 2);
  dispatcher.start();
  t.after(() => dispatcher.close());

  // Trigger stored() (queueMicrotask -> wake), dispatcher.scheduleTick(), engine.scheduleTick(), and engine.tick()
  // from inside a transaction that commits and ends before background callbacks run. Use issue.mention so it reaches
  // the custom decider rather than short-circuiting on the built-in issue.opened standing rule.
  let engineTickPromise;
  await store.pg.transaction(async () => {
    assert.equal(store.pg.inTransaction, true);
    await recordEvent(store, { ...offer('in-tx-wake', 42), type: 'issue.mention' });
    dispatcher.scheduleTick();
    engine.scheduleTick();
    engineTickPromise = engine.tick();
  });
  assert.equal(store.pg.inTransaction, false);

  await engineTickPromise;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && await eventState(store, 'in-tx-wake') !== 'decided') {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await dispatcher.idle();
  await engine.tick();

  assert.equal(await eventState(store, 'in-tx-wake'), 'decided');
  assert.deepEqual(deciderSawInTransaction, [false], 'background dispatcher must run outside the caller transaction ALS');
  assert.equal(errors.some(line => /UNSAFE_TRANSACTION|transaction has ended/i.test(line)), false, `unexpected transaction errors: ${errors.join('\n')}`);
});
