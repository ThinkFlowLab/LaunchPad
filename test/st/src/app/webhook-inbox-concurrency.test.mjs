import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { storeDatabaseUrl } from '../../../fixtures/store.mjs';
import { Database } from '../../../../dist/db/database.js';
import { acceptWebhook } from '../../../../dist/app/webhook.js';
import { WebhookProcessor, claimWebhookHead, enqueueWebhookInbox, processWebhookDelivery, readWebhookInbox, webhookQueueKey } from '../../../../dist/app/webhook-processor.js';
import { terminalStatuses } from '../../../../dist/tasks/event-subscriptions.js';

// The inbox in PostgreSQL (design/postgresql W5) with more than one connection at work: receivers deduplicate by their
// receipt, consumers claim only a queue's head under its advisory lock, and a lease that runs out lets another consumer
// take the head over while the first one's outcome is refused.

/** A second connection pool to the store's database, as a second control plane process would have. */
async function secondConnection(t, h) {
  const pg = new Database({ url: storeDatabaseUrl(h.database), applicationName: 'second-consumer', max: 2, log: () => {} });
  t.after(() => pg.close());
  return { pg };
}

/** Delivery rows of no project, each enqueued on its account's queue. */
async function enqueue(h, account, ids) {
  const rows = [];
  for (const id of ids) {
    await h.store.pg.sql`INSERT INTO deliveries (id, account_id, endpoint_id, delivery_id, event, route, status, duplicate, received_at, http_status,
      request_headers, payload, body_complete, response) VALUES (${id}, ${account}, 'ep', ${id}, 'ping', 'app', 'accepted', 0, now(), 200, '{}',
      ${Buffer.from('{"zen":"ok"}')}, 1, '{}')`;
    rows.push(await enqueueWebhookInbox(h.store, { deliveryRecordId: id, accountId: account, endpointId: 'ep', repositoryId: null, deliveryId: id, event: 'ping', action: '' }));
  }
  return rows;
}

test('the same delivery received twice at once is accepted once and processed once', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  const payload = { repository: { id: 101 }, action: 'opened', issue: { number: 1 } };
  const [first, second] = await Promise.all([h.hookAsync(a.path, a.secret, 'twice', payload), h.hookAsync(a.path, a.secret, 'twice', payload)]);
  assert.deepEqual([first.status, second.status], [200, 200]);
  assert.deepEqual([first.value.duplicate, second.value.duplicate].sort(), [false, true]);
  const [counts] = await h.store.pg.sql`SELECT (SELECT count(*)::int FROM processed_deliveries WHERE delivery_id = 'twice') AS receipts,
    (SELECT count(*)::int FROM webhook_inbox WHERE delivery_id = 'twice') AS queued, (SELECT count(*)::int FROM deliveries WHERE delivery_id = 'twice') AS archived`;
  assert.deepEqual({ ...counts }, { receipts: 1, queued: 1, archived: 2 });
  const [queuedRow] = await h.store.pg.sql`SELECT queue_key FROM webhook_inbox WHERE delivery_id = 'twice'`;
  assert.equal(queuedRow.queue_key, webhookQueueKey('101', a.id, 'issues'));
});

test('two consumers on one queue claim its head one at a time in order; another queue goes on meanwhile', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const other = await secondConnection(t, h), now = Date.now();
  const [one, two, three] = await enqueue(h, 'acc-1', ['q1-a', 'q1-b', 'q1-c']);
  await enqueue(h, 'acc-2', ['q2-a']);
  const queue = webhookQueueKey(null, 'acc-1');
  // Both race for the head: one wins it, the other finds it held.
  const raced = await Promise.all([claimWebhookHead(h.store, queue, now), claimWebhookHead(other, queue, now)]);
  assert.deepEqual(raced.filter(Boolean).map(row => row.seq), [one.seq]);
  // Behind a claimed head nothing else of the queue is claimed, by either consumer.
  assert.equal(await claimWebhookHead(other, queue, now), null);
  assert.equal(await claimWebhookHead(h.store, queue, now), null);
  // The other queue is not held up.
  assert.equal((await claimWebhookHead(other, webhookQueueKey(null, 'acc-2'), now))?.delivery_id, 'q2-a');
  // Each completion lets exactly one of the racing consumers take the next head.
  const order = [];
  for (let i = 0; i < 2; i++) {
    await h.store.pg.sql`UPDATE webhook_inbox SET state = 'completed', lease = NULL, lease_until = 0 WHERE state = 'processing' AND queue_key = ${queue}`;
    const claims = (await Promise.all([claimWebhookHead(h.store, queue, now), claimWebhookHead(other, queue, now)])).filter(Boolean);
    assert.equal(claims.length, 1);
    order.push(claims[0].seq);
  }
  assert.deepEqual(order, [two.seq, three.seq]);
});

test('a stale queue snapshot cannot override a live lease, completion or retry delay', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const other = await secondConnection(t, h), now = Date.now();
  for (const [state, lease, leaseUntil, retryAt] of [
    ['processing', 'winner', now + 60_000, 0],
    ['completed', null, 0, 0],
    ['pending', null, 0, now + 60_000],
  ]) {
    const [item] = await enqueue(h, state, [state]);
    // Hold a competing write open until the other connection has seen the old, due head
    // and is waiting to update it. Only the UPDATE target can see the new version then.
    const claim = Promise.withResolvers();
    const writer = h.store.pg.transaction(async sql => {
      await sql`UPDATE webhook_inbox SET state = ${state}, lease = ${lease}, lease_until = ${leaseUntil},
        next_attempt_at = ${retryAt} WHERE seq = ${item.seq}`;
      claimWebhookHead(other, item.queue_key, now).then(claim.resolve, claim.reject);
      for (let i = 0; i < 500; i++) {
        const [waiter] = await sql`SELECT 1 FROM pg_locks WHERE locktype = 'transactionid'
          AND transactionid = pg_current_xact_id()::xid AND NOT granted`;
        if (waiter) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail('the peer never waited for the inbox row');
    }, { retries: 0 });
    const [, result] = await Promise.all([writer, claim.promise]);
    assert.equal(result, null, state);
    const row = await readWebhookInbox(h.store.pg.sql, item.delivery_record_id);
    assert.deepEqual([row.state, row.lease, row.lease_until, row.next_attempt_at], [state, lease, leaseUntil, retryAt]);
  }
});

test('an expired lease is taken over, and the first holder can no longer complete the delivery', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const other = await secondConnection(t, h), now = Date.now();
  const [item] = await enqueue(h, 'acc-1', ['leased']);
  const queue = webhookQueueKey(null, 'acc-1');
  const first = await claimWebhookHead(h.store, queue, now, 1_000);
  assert.equal(first.seq, item.seq);
  assert.equal(await claimWebhookHead(other, queue, now + 999, 1_000), null, 'a live lease keeps the head');
  const second = await claimWebhookHead(other, queue, now + 1_000, 60_000);
  assert.equal(second.seq, item.seq);
  assert.notEqual(second.lease, first.lease);
  assert.deepEqual(await processWebhookDelivery(h.store, first, { lease: first.lease }), { processed: false, response: null, branchCleanup: null });
  assert.equal((await readWebhookInbox(h.store.pg.sql, 'leased')).state, 'processing');
  const readResponse = async () => {
    const [delivery] = await other.pg.sql`SELECT response FROM deliveries WHERE id=${item.delivery_record_id}`;
    return JSON.parse(delivery.response);
  };
  assert.deepEqual(await readResponse(), {}, 'the stale holder did not publish a response');
  const result = await processWebhookDelivery(h.store, second, { lease: second.lease });
  assert.equal(result.processed, true);
  assert.equal(result.response.record_id, 'leased');
  assert.deepEqual(await readResponse(), result.response);
  const done = await readWebhookInbox(h.store.pg.sql, 'leased');
  assert.deepEqual([done.state, done.lease, done.lease_until, done.attempts], ['completed', null, 0, 1]);
});

test('the trigger that cancels an ended task\'s subscriptions knows the same ended statuses as the code', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const [{ condition }] = await h.store.pg.sql`SELECT pg_get_triggerdef(oid) AS condition FROM pg_trigger WHERE tgname = 'event_subscriptions_task_ended'`;
  const listed = [...condition.matchAll(/'(\w+)'::text/g)].map(match => match[1]);
  assert.deepEqual(listed.sort(), [...terminalStatuses].sort());
});

test('a restarting consumer cannot reset another live webhook lease', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  await enqueue(h, 'acc-1', ['held']);
  const now = Date.now(), queue = webhookQueueKey(null, 'acc-1');
  const head = await claimWebhookHead(await secondConnection(t, h), queue, now, 1_000);
  let at = now;
  const restarting = new WebhookProcessor(h.store, { now: () => at });
  assert.equal(await restarting.recoverInterrupted(), 0);
  assert.equal((await readWebhookInbox(h.store.pg.sql, 'held')).lease, head.lease);
  at += 1_001;
  assert.equal(await restarting.recoverInterrupted(), 1);
  assert.equal((await readWebhookInbox(h.store.pg.sql, 'held')).state, 'pending');
});

test('#479 single-statement enqueueWebhookInbox and claimWebhookHead preserve commit-order seq and progress cleanly under high concurrency', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const other = await secondConnection(t, h);
  const queue = webhookQueueKey(null, 'acc-burst', 'check_run');

  // 1. Verify MATERIALIZED advisory lock runs BEFORE seq nextval:
  //    tx1 acquires the queue lock, tx2 starts enqueueWebhookInbox (must block before assigning seq),
  //    tx1 then enqueues row-first and commits -> row-first.seq MUST be < row-second.seq!
  for (const id of ['order-first', 'order-second']) {
    await h.store.pg.sql`INSERT INTO deliveries (id, account_id, endpoint_id, delivery_id, event, route, status, duplicate, received_at, http_status,
      request_headers, payload, body_complete, response) VALUES (${id}, 'acc-burst', 'ep', ${id}, 'check_run', 'check_run.completed', 'accepted', 0, now(), 200, '{}',
      ${Buffer.from('{}')}, 1, '{}')`;
  }
  const lockAcquired = Promise.withResolvers();
  const tx2Started = Promise.withResolvers();
  const tx1 = h.store.pg.transaction(async sql => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'webhook_inbox:' + queue}, 0))`;
    lockAcquired.resolve();
    await tx2Started.promise;
    // Brief pause so tx2 is waiting on pg_advisory_xact_lock in PostgreSQL before tx1 inserts.
    await new Promise(resolve => setTimeout(resolve, 60));
    return enqueueWebhookInbox(h.store, {
      deliveryRecordId: 'order-first',
      accountId: 'acc-burst',
      endpointId: 'ep',
      repositoryId: null,
      deliveryId: 'order-first',
      event: 'check_run',
      action: 'completed',
    }, sql);
  });
  await lockAcquired.promise;
  const tx2 = (async () => {
    tx2Started.resolve();
    return enqueueWebhookInbox(other, {
      deliveryRecordId: 'order-second',
      accountId: 'acc-burst',
      endpointId: 'ep',
      repositoryId: null,
      deliveryId: 'order-second',
      event: 'check_run',
      action: 'completed',
    });
  })();
  const [firstRow, secondRow] = await Promise.all([tx1, tx2]);
  assert.ok(firstRow.seq < secondRow.seq, `commit-order seq invariant violated: first=${firstRow.seq}, second=${secondRow.seq}`);

  // Clear the two rows before the high-concurrency enqueue + claim stress check.
  await h.store.pg.sql`UPDATE webhook_inbox SET state='completed', lease=NULL, lease_until=0 WHERE queue_key=${queue}`;

  // 2. High-concurrency burst: 20 concurrent enqueues on the same queue while a consumer continuously claims and completes heads.
  const burstIds = Array.from({ length: 20 }, (_, i) => `burst-${i + 1}`);
  for (const id of burstIds) {
    await h.store.pg.sql`INSERT INTO deliveries (id, account_id, endpoint_id, delivery_id, event, route, status, duplicate, received_at, http_status,
      request_headers, payload, body_complete, response) VALUES (${id}, 'acc-burst', 'ep', ${id}, 'check_run', 'check_run.completed', 'accepted', 0, now(), 200, '{}',
      ${Buffer.from('{}')}, 1, '{}')`;
  }
  const claimedSeqs = [];
  const claimedIds = [];
  let enqueuesDone = false;
  const consumer = (async () => {
    while (!enqueuesDone || claimedIds.length < burstIds.length) {
      const head = await claimWebhookHead(other, queue, Date.now());
      if (head) {
        claimedSeqs.push(head.seq);
        claimedIds.push(head.delivery_id);
        await other.pg.sql`UPDATE webhook_inbox SET state='completed', lease=NULL, lease_until=0 WHERE seq=${head.seq}`;
      } else {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    }
  })();

  await Promise.all(burstIds.map(id =>
    enqueueWebhookInbox(h.store, {
      deliveryRecordId: id,
      accountId: 'acc-burst',
      endpointId: 'ep',
      repositoryId: null,
      deliveryId: id,
      event: 'check_run',
      action: 'completed',
    }),
  ));
  enqueuesDone = true;
  await consumer;

  assert.equal(claimedIds.length, burstIds.length);
  assert.equal(new Set(claimedIds).size, burstIds.length, 'every delivery claimed exactly once');
  for (let i = 1; i < claimedSeqs.length; i++) {
    assert.ok(claimedSeqs[i] > claimedSeqs[i - 1], `strict FIFO seq order violated at index ${i}: ${claimedSeqs.join(',')}`);
  }
});

test('#479 Phase A CI fast-path executes on acceptWebhook transaction handle without pool deadlock under tight max=1 / max=2 pools', async t => {
  const h = await harness(t, undefined, { webhooks: { automatic: false } });
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  const endpointId = a.endpoints[0].id;

  const signHeaders = (event, delivery, raw) => ({
    'x-github-delivery': delivery,
    'x-github-event': event,
    'x-hub-signature-256': 'sha256=' + createHmac('sha256', a.secret).update(raw).digest('hex'),
  });
  const withTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms (${label}) — possible pool self-deadlock`)), ms);
      timer.unref?.();
    }),
  ]);
  const cloneStoreWithPool = pg => Object.assign(Object.create(Object.getPrototypeOf(h.store)), h.store, { pg });

  // 1. Single-connection pool (`max: 1`): any nested pool checkout inside `acceptWebhook`'s transaction deadlocks 100% deterministically.
  const poolOne = new Database({ url: storeDatabaseUrl(h.database), applicationName: 'phase-a-pool-1', max: 1, log: () => {} });
  t.after(() => poolOne.close());
  const storeOne = cloneStoreWithPool(poolOne);
  const shaOne = '1'.repeat(40);
  const wfOneRaw = JSON.stringify({
    action: 'in_progress',
    repository: { id: 101, full_name: 'octo/hello', private: false },
    workflow: { id: 7001, name: 'CI', path: '.github/workflows/ci.yml' },
    workflow_run: {
      id: 71001,
      workflow_id: 7001,
      name: 'CI',
      path: '.github/workflows/ci.yml',
      event: 'pull_request',
      status: 'in_progress',
      conclusion: null,
      head_branch: 'feat/pool-1',
      head_sha: shaOne,
      html_url: 'https://github.com/octo/hello/actions/runs/71001',
    },
  });
  const singleRes = await withTimeout(
    acceptWebhook(storeOne, a.id, endpointId, signHeaders('workflow_run', 'fast-pool-1-wf', wfOneRaw), Buffer.from(wfOneRaw), true),
    5_000,
    'max=1 workflow_run.in_progress',
  );
  assert.equal(singleRes.status, 200);
  assert.equal(singleRes.queued, false);

  // 2. Concurrent burst of 8 intermediate CI deliveries (4 workflow_run.in_progress + 4 check_run.created) on a `max: 2` pool.
  const poolTwo = new Database({ url: storeDatabaseUrl(h.database), applicationName: 'phase-a-pool-2', max: 2, log: () => {} });
  t.after(() => poolTwo.close());
  const storeTwo = cloneStoreWithPool(poolTwo);

  const requests = [];
  for (let i = 1; i <= 4; i++) {
    const sha = String(i + 1).repeat(40);
    const wfRaw = JSON.stringify({
      action: 'in_progress',
      repository: { id: 101, full_name: 'octo/hello', private: false },
      workflow: { id: 8000 + i, name: `CI-${i}`, path: `.github/workflows/ci-${i}.yml` },
      workflow_run: {
        id: 81000 + i,
        workflow_id: 8000 + i,
        name: `CI-${i}`,
        path: `.github/workflows/ci-${i}.yml`,
        event: 'push',
        status: 'in_progress',
        conclusion: null,
        head_branch: 'main',
        head_sha: sha,
        html_url: `https://github.com/octo/hello/actions/runs/${81000 + i}`,
      },
    });
    const crRaw = JSON.stringify({
      action: 'created',
      repository: { id: 101, full_name: 'octo/hello', private: false },
      check_run: {
        id: 91000 + i,
        name: `unit-${i}`,
        status: 'queued',
        conclusion: null,
        head_sha: sha,
        html_url: `https://github.com/octo/hello/runs/${91000 + i}`,
      },
    });
    requests.push(
      acceptWebhook(storeTwo, a.id, endpointId, signHeaders('workflow_run', `fast-pool-2-wf-${i}`, wfRaw), Buffer.from(wfRaw), true),
      acceptWebhook(storeTwo, a.id, endpointId, signHeaders('check_run', `fast-pool-2-cr-${i}`, crRaw), Buffer.from(crRaw), true),
    );
  }

  const results = await withTimeout(Promise.all(requests), 10_000, 'max=2 burst of 8 intermediate CI deliveries');
  assert.equal(results.length, 8);
  for (const r of results) {
    assert.equal(r.status, 200);
    assert.equal(r.queued, false);
    assert.equal(r.inboxRow, null);
  }

  // Verify all metadata and commit_checks projections committed atomically while webhook_inbox stayed empty.
  const [counts] = await h.store.pg.sql`
    SELECT (SELECT count(*)::int FROM workflow_run_metadata WHERE repository_id = '101' AND run_id IN (71001, 81001, 81002, 81003, 81004)) AS wf_meta,
           (SELECT count(*)::int FROM commit_checks WHERE repository_id = '101' AND check_key LIKE 'workflow:%') AS wf_checks,
           (SELECT count(*)::int FROM commit_checks WHERE repository_id = '101' AND check_key LIKE 'check:unit-%') AS cr_checks,
           (SELECT count(*)::int FROM webhook_inbox WHERE repository_id = '101') AS inbox_rows
  `;
  assert.deepEqual({ ...counts }, { wf_meta: 5, wf_checks: 5, cr_checks: 4, inbox_rows: 0 });
});
