import { pgStatements, seed } from '../../../fixtures/store.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { Dispatcher } from '../../../../dist/dispatch/worker.js';
import { claimDispatchEvent } from '../../../../dist/dispatch/repo.js';
import { queueSubscriptionFallbackEvent } from '../../../../dist/dispatch/store.js';
import { configureSubscriptionFallback, executeTaskSubscriptionTool, resetSubscriptionFallbackConfig } from '../../../../dist/tasks/event-subscriptions.js';
import { copyGet, copyAll } from '../../../fixtures/identity-copies.mjs';

// The dispatcher claims due events from one bounded scan window. Events of one Issue are decided in order, so a backlog
// of that Issue cannot run anyway; it must not fill the window and hide the work of other objects and projects.
const offered = JSON.stringify([{ id: 'review', work: 'review.issue', title: '检视 Issue',
  spec: { type: 'object', kind: 'review.issue', number: 5, head: null, input: {}, delivery: null } }]);

async function add(store, row) {
  await seed(store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,lease,lease_until,next_run_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, row.id, row.repository, 'key-' + row.id, 'issue.updated', 'webhook', 'issue', row.number, '积压事件 ' + row.id, '{}',
    offered, row.state ?? 'pending', row.lease ?? null, row.leaseUntil ?? null, row.nextRunAt ?? 0, row.createdAt);
}
// A decider that never answers: claimed events stay dispatching, so a claim is visible without running a model.
function held() {
  const seen = [];
  // A claimed event reaches the decider once its context is read (PostgreSQL), after the scan that claimed it.
  const reached = async count => { for (const until = Date.now() + 10000; seen.length < count && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 5)); };
  return { seen, reached, decide: (store, context) => { seen.push(String(context.event.id)); return new Promise(() => {}); } };
}
async function projects(t) {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  return { h, admin, a };
}

test('a backlog of one Issue filling the scan window does not starve another project', async t => {
  const { h, admin, a } = await projects(t);
  await repository(admin, a.id, '101'); await repository(admin, a.id, '202');
  for (const id of ['101', '202']) await admin(`/api/repositories/${id}/policy`, 'PATCH', { review_enabled: true });
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString();
  // The Issue's oldest event waits for its next attempt; 200 later updates of it are due but cannot run before it.
  await add(h.store, { id: 'a-first', repository: '101', number: 5, createdAt: at(0), nextRunAt: Date.now() + 600000 });
  for (let i = 0; i < 200; i++) await add(h.store, { id: 'a-' + i, repository: '101', number: 5, createdAt: at(i + 1) });
  await add(h.store, { id: 'b', repository: '202', number: 9, createdAt: at(1000) });
  const decider = held(), dispatcher = new Dispatcher(h.store, decider.decide);
  dispatcher.tick(); await decider.reached(1);
  assert.deepEqual(decider.seen, ['b'], 'the scan reaches the other project instead of walking one Issue backlog');
  assert.equal(copyGet(h.store, 'SELECT state FROM dispatch_events WHERE id=?', 'b').state, 'dispatching');
  assert.deepEqual(copyAll(h.store, "SELECT id FROM dispatch_events WHERE id<>'b' AND state<>'pending'"), [], 'the blocked backlog keeps waiting');
});

test('a live lease and a waiting predecessor keep an object in order; an expired lease is taken over', async t => {
  const { h, admin, a } = await projects(t);
  for (const id of ['303', '404']) { await repository(admin, a.id, id); await admin(`/api/repositories/${id}/policy`, 'PATCH', { review_enabled: true }); }
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString(), now = Date.now();
  await add(h.store, { id: 'c-first', repository: '303', number: 7, createdAt: at(0), state: 'dispatching', lease: 'live-lease', leaseUntil: now + 60000 });
  await add(h.store, { id: 'c-later', repository: '303', number: 7, createdAt: at(1) });
  await add(h.store, { id: 'd-first', repository: '404', number: 8, createdAt: at(2), state: 'dispatching', lease: 'stale-lease', leaseUntil: now - 1000 });
  await add(h.store, { id: 'd-later', repository: '404', number: 8, createdAt: at(3) });
  const decider = held(), dispatcher = new Dispatcher(h.store, decider.decide);
  dispatcher.tick(); await decider.reached(1);
  assert.deepEqual(decider.seen, ['d-first'], 'only the event whose lease ran out is taken over');
  assert.equal(copyGet(h.store, 'SELECT lease FROM dispatch_events WHERE id=?', 'c-first').lease, 'live-lease', 'a valid lease is left alone');
  assert.equal(copyGet(h.store, 'SELECT state FROM dispatch_events WHERE id=?', 'c-later').state, 'pending', 'a waiting predecessor keeps the object in order');
  assert.equal(copyGet(h.store, 'SELECT state FROM dispatch_events WHERE id=?', 'd-later').state, 'pending', 'the successor waits for the event taken over before it');
  assert.notEqual(copyGet(h.store, 'SELECT lease FROM dispatch_events WHERE id=?', 'd-first').lease, 'stale-lease');
});

test('a scan with more runnable objects than slots still claims no more than the configured concurrency', async t => {
  const { h, admin, a } = await projects(t);
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString();
  for (let i = 0; i < 6; i++) {
    const id = String(500 + i);
    await repository(admin, a.id, id); await admin(`/api/repositories/${id}/policy`, 'PATCH', { review_enabled: true });
    await add(h.store, { id: 'e-' + i, repository: id, number: 20 + i, createdAt: at(i) });
  }
  const decider = held(), dispatcher = new Dispatcher(h.store, decider.decide, undefined, 2);
  dispatcher.tick(); await decider.reached(2);
  assert.equal(decider.seen.length, 2, 'two slots, two events');
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM dispatch_events WHERE state='dispatching'").n, 2);
  assert.equal(copyGet(h.store, "SELECT count(*) n FROM dispatch_events WHERE state='pending'").n, 4);
  // While all concurrency slots are full, repeated tick() calls skip scanning dispatch_events for due events altogether.
  const { seen } = await pgStatements(h.store, () => dispatcher.tick());
  assert.equal(seen.filter(statement => /FROM dispatch_events\b/.test(statement)).length, 0,
    'tick() exits before querying dispatch_events when concurrency is saturated');
});

test('draining a synchronous ignore backlog yields to timers between batches and does not wake onApplied', async t => {
  const { h, admin, a } = await projects(t);
  await repository(admin, a.id, '701');
  await admin('/api/repositories/701/policy', 'PATCH', { review_enabled: true });
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString();
  // Insert 24 subscription.check events with empty options/continuations (no active subscriptions): each resolves
  // synchronously to ignore with zero awaits.
  for (let i = 0; i < 24; i++) {
    await seed(h.store,
      `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
       VALUES(?,'701',?,'subscription.check','github',NULL,NULL,?,'{}','[]',?,'pending',0,?)`,
      `sub-${i}`, `key-sub-${i}`, `stale check ${i}`, `701:sub:${i}`, at(i),
    );
  }
  let appliedCalls = 0;
  const dispatcher = new Dispatcher(h.store, async () => assert.fail('stale subscription.check must not call LLM'), () => { appliedCalls++; }, 4);
  t.after(() => dispatcher.close());
  let decidedWhenTimerFired = null;
  const timerRan = new Promise(resolve => {
    setTimeout(() => {
      decidedWhenTimerFired = Number(copyGet(h.store, "SELECT count(*) n FROM dispatch_events WHERE state='decided'").n);
      resolve();
    }, 0);
  });
  dispatcher.tick();
  await timerRan;
  assert.ok(decidedWhenTimerFired !== null && decidedWhenTimerFired < 24,
    `timer must run before the entire 24-event synchronous backlog drains (got ${decidedWhenTimerFired}/24)`);
  // Wait for the remaining scheduled macrotask batches to finish draining. A claimed event is no longer pending but is
  // decided only once its decision committed, so both states count as not drained (read in PostgreSQL, not the copy).
  const deadline = Date.now() + 5000, left = async () => Number((await h.store.pg.sql`SELECT count(*) n FROM dispatch_events WHERE state IN ('pending','dispatching')`)[0].n);
  while (await left() > 0) {
    assert.ok(Date.now() < deadline, 'backlog must finish draining');
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(Number((await h.store.pg.sql`SELECT count(*) n FROM dispatch_events WHERE state='decided' AND decision='ignore'`)[0].n), 24);
  assert.equal(appliedCalls, 0, 'pure ignore decisions must not trigger redundant engine ticks');
});

test('subscription.check backlog never starves core repository events while preserving per-object order', async t => {
  const { h, admin, a } = await projects(t);
  for (const id of ['801', '802']) {
    await repository(admin, a.id, id);
    await admin(`/api/repositories/${id}/policy`, 'PATCH', { review_enabled: true });
  }
  const base = Date.parse('2026-11-11T00:00:00.000Z'), at = i => new Date(base + i * 1000).toISOString();
  // Seed a burst of earlier subscription.check events on repo 801 (including one on PR #7817).
  for (let i = 0; i < 10; i++) {
    await seed(
      h.store,
      `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
       VALUES(?,'801',?,'subscription.check','github',NULL,NULL,?,'{"webhook_event":"workflow_run"}','[]',?,'pending',0,?)`,
      `sub-burst-${i}`, `key-sub-burst-${i}`, `sub check ${i}`, `801:event:sub-${i}`, at(i),
    );
  }
  await seed(
    h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('sub-pr-7817','801','key-sub-pr-7817','subscription.check','github','pr',7817,'sub check 7817','{"webhook_event":"pull_request"}','[]','801:pr:7817','pending',0,?)`,
    at(11),
  );
  // Later core events: one on the SAME PR #7817 (must wait behind sub-pr-7817), one on another Issue in 801, one in repo 802.
  await seed(
    h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('same-pr-7817','801','key-same-pr-7817','pull_request.updated','github','pr',7817,'update 7817','{}',?,'801:pr:7817','pending',0,?),
           ('core-issue-801','801','key-core-issue-801','issue.updated','github','issue',100,'update 100','{}',?,'801:issue:100','pending',0,?),
           ('core-issue-802','802','key-core-issue-802','issue.updated','github','issue',200,'update 200','{}',?,'802:issue:200','pending',0,?)`,
    offered, at(12), offered, at(13), offered, at(14),
  );

  const decider = held(), dispatcher = new Dispatcher(h.store, decider.decide, undefined, 2);
  dispatcher.tick();
  await decider.reached(2);
  assert.deepEqual(
    decider.seen.sort(),
    ['core-issue-801', 'core-issue-802'],
    'core events on other objects/repos must be claimed ahead of subscription.check backlog',
  );
  assert.equal(
    copyGet(h.store, "SELECT state FROM dispatch_events WHERE id='same-pr-7817'").state,
    'pending',
    'same-PR core event must still wait behind its earlier subscription.check on the same thread/object',
  );
  // With both runnable core events already dispatching, the next claim must take the oldest subscription.check head
  // in a single candidate scan (never same-pr-7817, which is still behind sub-pr-7817 on thread 801:pr:7817).
  const { result: nextClaim, seen: claimSql } = await pgStatements(h.store, () => claimDispatchEvent(h.store));
  assert.equal(nextClaim?.id, 'sub-burst-0');
  assert.equal(claimSql.filter(s => /WITH active AS MATERIALIZED/.test(s)).length, 1, 'single scan even when only subscription.check is runnable');
  assert.equal(copyGet(h.store, "SELECT state FROM dispatch_events WHERE id='same-pr-7817'").state, 'pending');
  // Passing an active head in `excluded` must still keep its later thread successor blocked.
  await seed(
    h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('sub-burst-1-next','801','key-sub-burst-1-next','issue.updated','github',NULL,NULL,'after sub-burst-1','{}',?,'801:event:sub-1','pending',0,?)`,
    offered, at(15),
  );
  const excludedClaim = await claimDispatchEvent(h.store, ['sub-burst-1']);
  assert.notEqual(excludedClaim?.id, 'sub-burst-1-next', 'excluded head still blocks later event on same thread');
});

test('hourly Dispatcher filtered pruning drains bursts above the 500-row batch cap', async t => {
  const { h, admin, a } = await projects(t);
  await repository(admin, a.id, '901');
  const expiredAt = new Date(Date.now() - 8 * 86_400_000).toISOString();
  const freshAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
  await h.store.pg.sql`
    INSERT INTO dispatch_events(id,repository_id,event_key,type,source,summary,facts,options,thread_key,state,created_at)
    SELECT 'filt-old-' || n, '901', 'filt-old-' || n, 'issue.updated', 'github', 'old', '{}', '[]', '901:t:' || n, 'filtered', ${expiredAt}
    FROM generate_series(1, 620) n
    UNION ALL
    SELECT 'filt-fresh-' || n, '901', 'filt-fresh-' || n, 'issue.updated', 'github', 'fresh', '{}', '[]', '901:f:' || n, 'filtered', ${freshAt}
    FROM generate_series(1, 5) n
  `;
  const dispatcher = new Dispatcher(h.store, async () => ({ action: 'ignore', reason: 'noop' }));
  await dispatcher.tick();
  await dispatcher.close();
  const [{ n }] = await h.store.pg.sql`SELECT count(*)::int AS n FROM dispatch_events WHERE repository_id='901' AND state='filtered'`;
  assert.equal(n, 5, 'all 620 expired filtered events across multiple 500-row batches must drain while fresh filtered rows stay');
});

test('coalesced subscription.check uses <repo>:subcheck with NULL object_type/object_number so it never blocks same-PR core events (#300)', async t => {
  const { h, admin, a } = await projects(t);
  t.after(() => {
    resetSubscriptionFallbackConfig();
    configureSubscriptionFallback({ debounceMs: 0, cooldownMs: 0 });
  });
  await repository(admin, a.id, '901');
  await admin('/api/repositories/901/policy', 'PATCH', { review_enabled: true });

  const now = Date.now();
  configureSubscriptionFallback({ debounceMs: 30_000, cooldownMs: 30_000, maxBatchSize: 50, maxEvalsPerSubscription: 10, now: () => now });
  const nowIso = new Date(now).toISOString();
  await seed(
    h.store,
    "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES('t-sub-901','901','task.request','waiting_event','Wait PR 7817',7817,?,?)",
    nowIso,
    nowIso,
  );
  const task = copyGet(h.store, "SELECT * FROM tasks WHERE id='t-sub-901'");
  await executeTaskSubscriptionTool(h.store, task, 'subscribe_event', {
    events: ['pull_request'],
    object_number: 7817,
    action: '*',
    release_slot: false,
    timeout_seconds: 1800,
    note: 'fuzzy PR #7817 watcher',
  });

  // Queue a subscription.check referencing PR #7817 BEFORE the core pull_request.synchronize on PR #7817.
  const queued = await queueSubscriptionFallbackEvent(
    h.store,
    '901',
    'pull_request',
    {
      action: 'edited',
      pull_request: { number: 7817, title: 'PR #7817', state: 'open', head: { sha: 'b'.repeat(40), ref: 'feat/7817' }, base: { ref: 'main' } },
    },
    'deliv-sub-901-1',
    now,
  );
  assert.equal(queued, 1);

  const [subEvent] = await h.store.pg.sql`SELECT id, thread_key, object_type, object_number, next_run_at FROM dispatch_events WHERE repository_id='901' AND type='subscription.check'`;
  assert.equal(subEvent.thread_key, '901:subcheck');
  assert.equal(subEvent.object_type, null);
  assert.equal(subEvent.object_number, null);
  assert.equal(Number(subEvent.next_run_at), now + 30_000);

  // Now insert a later core event on the SAME PR #7817: it must be claimed immediately without being blocked by the earlier pending subscription.check!
  await seed(
    h.store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,thread_key,state,next_run_at,created_at)
     VALUES('core-sync-7817','901','key-core-sync-7817','pull_request.synchronize','github','pr',7817,'sync 7817','{}',?,'901:pr:7817','pending',0,?)`,
    offered,
    new Date(now + 1000).toISOString(),
  );
  const claimed = await claimDispatchEvent(h.store, [], now + 1000);
  assert.equal(claimed?.id, 'core-sync-7817', 'same-PR core event must never wait behind an earlier subscription.check');
  assert.equal(copyGet(h.store, 'SELECT state FROM dispatch_events WHERE id=?', subEvent.id).state, 'pending');
});
