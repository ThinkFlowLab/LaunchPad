import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { claimWrite, confirmWrite, finishUnconfirmedWrite, priorWriteClaim } from '../../../../dist/github/write-repo.js';
import { activateActions, claimActionsScan, patchActionsScan, readActionsScan, recordActionsRun, withActionsScan } from '../../../../dist/actions/storage.js';
import { ReleaseService } from '../../../../dist/releases/service.js';
import { writeReleaseEffect } from '../../../../dist/releases/storage.js';
import { blockedUntil, record, refused, userBucket } from '../../../../dist/github/rate-limits.js';

async function fixture(t) {
  const key = Buffer.alloc(32, 19), store = await openStore(':memory:', key);
  const options = store.pg.pool.options;
  const database = new Database({ url: process.env.BOT_TEST_DATABASE_URL.replace(/\/[^/]*$/, '/' + options.database),
    applicationName: 'bot-test-delivery-peer', max: 4 });
  const peer = await Store.open(':memory:', key, { database });
  // The peer opened before the repository was created: its identity directory reads the registration again now, rather
  // than when the notice of it arrives.
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('a','fixture','bot_account','{}','now')");
  await seed(store, "INSERT INTO repositories VALUES('101','fixture/repo','10','a')");
  await peer.directory.refresh(['repositories']);
  await seed(store, "INSERT INTO policies(repository_id,enabled,actions_failures_enabled,development_enabled) VALUES('101',1,1,1)");
  t.after(async () => { await peer.closeAsync(); await database.close(); await store.closeAsync(); });
  return { store, peer };
}

test('a committed send claim serializes two connections and survives an unknown answer', async t => {
  const { store, peer } = await fixture(t);
  const req = { scope: 'task:t', key: 'comment', repository: '101', actor: '{}', method: 'POST', path: '/issues/3/comments', marker: 'marker', digest: 'body' };
  const results = await Promise.all([claimWrite(store, req), claimWrite(peer, req)]);
  const winner = results.find(row => row.id), competitor = results.find(row => row.previous);
  assert.ok(winner);
  assert.equal(competitor.previous.id, winner.id);
  await finishUnconfirmedWrite(store, winner.id, 'unknown', null, 'github_response_unknown');
  assert.equal((await claimWrite(peer, req)).previous.state, 'unknown');
  await confirmWrite(peer, winner.id, 201, null, { id: 77 });
  assert.equal((await priorWriteClaim(store, req.scope, req.key)).response, '{"id":77}');
  await finishUnconfirmedWrite(store, winner.id, 'failed', 403, 'github_permission_403');
  assert.equal((await priorWriteClaim(peer, req.scope, req.key)).state, 'sent');
});

test('Actions activation commits with its transaction and a stale scan cannot move the next generation or its attempts', async t => {
  const { store, peer } = await fixture(t), id = '101';
  const stamp = '2026-12-05T01:00:00.000Z';
  await assert.rejects(store.pg.transaction(async () => {
    await activateActions(store, id, stamp);
    throw new Error('rolled back');
  }), /rolled back/);
  assert.equal(await readActionsScan(peer, id), undefined);
  await activateActions(store, id, stamp);
  const claimed = await Promise.all([claimActionsScan(store, id), claimActionsScan(peer, id)]);
  const lease = claimed.find(Boolean);
  assert.ok(lease);
  assert.equal(claimed.filter(Boolean).length, 1);
  await withActionsScan(store, id, lease, async sql => {
    const run = { id: 42, status: 'completed', run_attempt: 2 };
    await recordActionsRun(sql, id, run);
    await recordActionsRun(sql, id, run);
  });
  await patchActionsScan(store, id, lease, { cursor: 10, page_data: '{}' });
  // Enabled again by two control planes at once: each moves the scan to a generation of its own, one after the other.
  await Promise.all([activateActions(store, id, stamp), activateActions(peer, id, stamp)]);
  const next = await claimActionsScan(peer, id);
  assert.ok(next && next !== lease);
  await assert.rejects(patchActionsScan(store, id, lease, { cursor: 99 }), { code: 'actions_lease_lost' });
  const saved = await readActionsScan(peer, id);
  assert.equal(saved.enabled_at, '2026-12-05T01:00:00.002Z');
  assert.equal(saved.cursor, 0);
  assert.equal(saved.page_data, null);
  assert.equal((await store.pg.sql`SELECT count(*) AS n FROM actions_failure_attempts`)[0].n, 1);
});

test('competing releases cannot occupy one project and a replaced lease cannot complete an effect', async t => {
  const { store, peer } = await fixture(t);
  const first = new ReleaseService(store), second = new ReleaseService(peer);
  const now = new Date().toISOString();
  await store.pg.sql`INSERT INTO project_releases (id,repository_id,version,target_sha,actor_id,stage,active,data,created_at,updated_at)
    VALUES ('r1','101','v1.0.0','sha','actor','draft',0,'{}',${now},${now}),
           ('r2','101','v1.0.1','sha','actor','draft',0,'{}',${now},${now})`;
  const attempts = await Promise.allSettled([first.claim('r1', 1), second.claim('r2', 1)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  const previous = attempts.find(result => result.status === 'fulfilled').value;
  const operation = previous.id + ':draft';
  await writeReleaseEffect(store, previous, operation, 'draft', 'hash', 'inflight');
  await peer.pg.sql`UPDATE project_releases SET lease_until=0 WHERE id=${previous.id}`;
  const current = await second.claim(previous.id, 1);
  await assert.rejects(first.save(previous, { detail: 'old' }), { code: 'release_lease_lost' });
  await assert.rejects(writeReleaseEffect(store, previous, operation, 'draft', 'hash', 'sent', { id: 2 }), { code: 'release_lease_lost' });
  await writeReleaseEffect(peer, current, operation, 'draft', 'hash', 'sent', { id: 3 });
  assert.equal((await store.pg.sql`SELECT response FROM release_effects WHERE id=${operation}`)[0].response, '{"id":3}');
});

test('an older response cannot reopen an exhausted window or shorten a refusal across connections', async t => {
  const { store, peer } = await fixture(t), bucket = userBucket('a'), now = Date.now();
  const reset = now + 60_000;
  await record(store, bucket, 'core', { quota: 10, remaining: 0, used: 10, reset_at: reset }, now);
  await record(peer, bucket, 'core', { quota: 10, remaining: 8, used: 2, reset_at: reset }, now + 20);
  assert.equal(await blockedUntil(peer, bucket, now + 30), reset);
  await refused(store, bucket, new Headers({ 'retry-after': '120' }), now + 40);
  await refused(peer, bucket, new Headers({ 'retry-after': '100' }), now + 50);
  await record(peer, bucket, 'core', { quota: 10, remaining: 10, used: 0, reset_at: reset + 60_000 }, now + 60);
  assert.equal(await blockedUntil(store, bucket, now + 70), now + 120_040);
});
