import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { storeDatabaseUrl } from '../../../fixtures/store.mjs';
import { Database } from '../../../../dist/db/database.js';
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
