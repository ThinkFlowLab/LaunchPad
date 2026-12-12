import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { dispatchPayloads, dispatchUpdateDataPg, dispatchUpdateRef, resolvedWakeEvents, storeDispatchPayloads } from '../../../../dist/storage/dispatch-payloads.js';
import { deliveryBody, writeDeliveryBody } from '../../../../dist/storage/webhook-bodies.js';
import { RetentionCleanup, saveRetention } from '../../../../dist/storage/retention.js';
import { storedInput, taskInput } from '../../../../dist/storage/payloads.js';
import { continuations, dispatchContext, recordEvent } from '../../../../dist/dispatch/store.js';
import { roundUpdatesAfter } from '../../../../dist/review/sessions.js';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

const received = '2026-11-01T00:00:00.000Z';
const body = { action: 'created', issue: { number: 12, body: 'ORIGINAL_ISSUE '.repeat(300) },
  comment: { id: 42, body: 'ORIGINAL_COMMENT '.repeat(300) }, repository: { id: 101, full_name: 'owner/project' } };
const trigger = { reason: 'mentioned', actor: 'member' };
const enrich = { ...body, trigger, pull_request: { number: 12, body: 'LIVE_PR '.repeat(300) } };
const synthetic = { wake_type: 'pull_request.conflicted', reason: 'conflict', summary: 'SYNTHETIC '.repeat(300) };
const merge = { key: 'join', data: { ...trigger, object: body.issue, comment: body.comment }, trigger, kinds: ['review.pr'] };
const option = (id, input, delivery = 'archived') => ({ id, title: id, work: 'reply',
  spec: { type: 'generic', number: 12, delivery, input } });
const options = [option('whole', body), option('enriched', enrich), option('synthetic', synthetic)];

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-payloads-'));
  const store = await openStore(join(dir, 'control.sqlite'), Buffer.alloc(32, 3));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','owner/project','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,capability_ceiling) VALUES('101',1,'comment')");
  return store;
}

async function archive(store, id = 'archived') {
  const buffer = Buffer.from(JSON.stringify(body, null, 1));
  const file = await writeDeliveryBody(store, '101', id, buffer);
  await seed(store, `INSERT INTO deliveries(id,account_id,repository_id,delivery_id,event,route,status,duplicate,received_at,
    http_status,request_headers,payload,body_complete,response,payload_ref,payload_sha256,payload_bytes)
    VALUES(?,'a','101',?,'issue_comment','issue_comment.created','accepted',0,?,200,'{}',x'',1,'{}',?,?,?)`,
    id, 'github-' + id, received, file.ref, file.sha256, file.bytes);
  return file;
}

const eventRow = (store, key) => copyGet(store, 'SELECT * FROM dispatch_events WHERE event_key=?', key);
async function saveLegacy(store, key, delivery, list, data) {
  await seed(store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,delivery_id,summary,facts,options,merge,created_at)
    VALUES(?,'101',?,'pull_request.mention','github','pr',12,?,'Fixture','{}',?,?,?)`,
    key, key, delivery, JSON.stringify(list), data && JSON.stringify(data), received);
}

test('new dispatch options and merge documents keep references and restore the same values', async t => {
  const store = await fixture(t);
  await archive(store);
  const event = { repositoryId: '101', key: 'new', type: 'pull_request.mention', source: 'github', delivery: 'archived',
    object: { type: 'pr', number: 12 }, summary: 'Fixture', facts: {}, options, merge };
  assert.equal(await recordEvent(store, event), 1);
  const row = eventRow(store, 'new'), storedOptions = JSON.parse(row.options), storedMerge = JSON.parse(row.merge);
  for (const entry of storedOptions) assert.match(entry.spec.input_ref.$dispatchBlob, /^[a-f0-9]{64}$/);
  assert.match(storedMerge.data_ref.$dispatchBlob, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(row.options + row.merge, /ORIGINAL_ISSUE|ORIGINAL_COMMENT|LIVE_PR|SYNTHETIC/);
  assert.deepEqual(dispatchPayloads(store, row).options(), options);
  assert.deepEqual(dispatchPayloads(store, row).merge(), merge);
  assert.deepEqual((await dispatchContext(store, row)).options, options);
  assert.equal(await recordEvent(store, event), 0);
  assert.equal(copyGet(store, 'SELECT count(*) n FROM dispatch_events').n, 1);
});

test('review updates and task wake events reuse merge data across webhook expiry', async t => {
  const store = await fixture(t), file = await archive(store);
  const projectedFile = await archive(store, 'projected');
  const event = { repositoryId: '101', key: 'dispatch', type: 'pull_request.mention', source: 'github', delivery: 'archived',
    object: { type: 'pr', number: 12 }, summary: 'Fixture', facts: {}, options, merge };
  const whole = await storeDispatchPayloads(store, '101', 'archived', options, merge, body);
  const projectedOption = option('piece', { issue: body.issue, trigger }, 'projected');
  const partial = await storeDispatchPayloads(store, '101', 'projected', [projectedOption], null, body);
  await saveLegacy(store, event.key, event.delivery, JSON.parse(whole.options), JSON.parse(whole.merge));
  await saveLegacy(store, 'projected-dispatch', 'projected', JSON.parse(partial.options), null);
  const row = eventRow(store, 'dispatch'), wakeRef = dispatchUpdateRef(store, row.id), updateRef = { ...wakeRef, at: received };
  const wakeInput = await storedInput(store, { wake_events: [wakeRef] }, '101');
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input) VALUES('t','101','task.request','queued','Fixture',?)", wakeInput);
  await seed(store, "INSERT INTO review_updates(task_id,event_key,data) VALUES('t','update',?)", JSON.stringify({ ...merge.data, at: received }));
  const task = copyGet(store, "SELECT * FROM tasks WHERE id='t'");
  const inlineUpdates = await roundUpdatesAfter(store, task, 0);
  await seed(store, "UPDATE review_updates SET data=? WHERE task_id='t' AND event_key='update'", JSON.stringify(updateRef));
  assert.deepEqual(await roundUpdatesAfter(store, task, 0), inlineUpdates);
  const read = async () => {
    const current = eventRow(store, 'dispatch'), payloads = dispatchPayloads(store, current);
    await payloads.load();
    return [payloads.options(), payloads.merge(), await roundUpdatesAfter(store, task, 0),
      await dispatchUpdateDataPg(store, JSON.stringify(updateRef)), await resolvedWakeEvents(store, taskInput(store, wakeInput))];
  };
  const before = await read();
  assert.deepEqual(before[3], { ...merge.data, at: received });
  assert.deepEqual(before[4].wake_events, [merge.data]);
  assert.equal(await storedInput(store, before[4], '101'), wakeInput);
  assert.doesNotMatch(wakeInput, /ORIGINAL_COMMENT/);
  const forged = { $dispatchMerge: row.id };
  assert.deepEqual((await resolvedWakeEvents(store, taskInput(store, JSON.stringify({ wake_events: [forged] })))).wake_events, [forged]);

  assert.equal(existsSync(join(store.webhookBodiesDir, file.ref)), true);
  await saveRetention(store, 'admin', { webhook_payload_days: 7 });
  const cleanup = await new RetentionCleanup(store, undefined, { now: () => Date.parse('2026-12-02T00:00:00Z') }).run();
  assert.deepEqual(cleanup.deliveries, { count: 2, bytes: file.bytes + projectedFile.bytes, failed: 0 });
  const delivery = copyGet(store, "SELECT * FROM deliveries WHERE id='archived'");
  assert.ok(delivery.payload_removed_at && delivery.dispatch_payload_sha256);
  assert.equal(deliveryBody(store, delivery).length, 0, 'expired webhook API body stays expired');
  assert.equal(existsSync(join(store.webhookBodiesDir, file.ref)), false);
  assert.deepEqual(await read(), before);
  const projected = copyGet(store, "SELECT dispatch_payload_sha256 FROM deliveries WHERE id='projected'");
  assert.deepEqual(store.trajectories.getBlob(projected.dispatch_payload_sha256), { issue: body.issue });
  const projectedPayloads = dispatchPayloads(store, eventRow(store, 'projected-dispatch'));
  await projectedPayloads.load();
  assert.deepEqual(projectedPayloads.options()[0].spec.input, { issue: body.issue, trigger });
});
