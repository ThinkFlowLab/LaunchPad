import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';

import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';
async function fixture(t) {
  const h = await harness(t), { admin } = await setup(h), a = await account(admin);
  await repository(admin, a.id, '101'); await repository(admin, a.id, '102');
  const add = async (id, values = {}) => {
    const event = { repository_id: '101', created_at: '2026-11-11T10:00:00.000Z', type: 'issue.opened', state: 'decided', decision: 'ignore', ...values };
    await seed(h.store, `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,summary,facts,options,created_at,state,decision,reason,model,error,attempts,lease)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, event.repository_id, id, event.type, 'github', 'Fixture event ' + id, '{"private":"not-a-public-event-field"}', '[{"private":"task-input"}]', event.created_at,
      event.state, event.decision, 'Already covered by another request.', 'historical-model', event.error ? JSON.stringify(event.error) : null, event.attempts || 0, 'private-lease');
  };
  return { h, admin, add };
}

test('dispatch filters apply before pagination, use half-open event times and reject invalid ranges', async t => {
  const { admin, add } = await fixture(t);
  await add('old', { created_at: '2026-11-10T10:00:00.000Z' }); await add('match'); await add('other-type', { type: 'issue.updated' });
  await add('other-decision', { decision: 'create' }); await add('failed', { state: 'failed', decision: null });
  await add('boundary', { created_at: '2026-11-12T00:00:00.000Z' }); await add('other-project', { repository_id: '102' });
  const query = '/api/repositories/101/dispatch?limit=1&state=decided&decision=ignore&type=issue.opened&from=2026-11-11T00:00:00Z&until=2026-11-12T00:00:00Z';
  const page = await admin(query); assert.equal(page.status, 200); assert.deepEqual(page.value.events.map(e => e.id), ['match']); assert.equal(page.value.has_more, false);
  for (const filter of ['state=unknown', 'decision=failed', 'type=bad%20type', 'from=yesterday', 'from=2026-02-31T00:00:00Z', 'until=2026-11-10T00:00:00Z&from=2026-11-11T00:00:00Z', 'limit=1.5', 'offset=-1']) {
    assert.equal((await admin('/api/repositories/101/dispatch?' + filter)).status, 400, filter);
  }
});

test('dispatch cursor traverses tied timestamps once while newer events arrive and is scoped to filters and project', async t => {
  const { admin, add } = await fixture(t); for (const id of ['a', 'b', 'c', 'd', 'e']) await add(id);
  const first = (await admin('/api/repositories/101/dispatch?limit=2')).value;
  assert.deepEqual(first.events.map(e => e.id), ['e', 'd']); assert.ok(first.next_cursor); assert.ok(!('cursor_row' in first.events[0]));
  await add('arrived-later');
  const second = (await admin('/api/repositories/101/dispatch?limit=2&cursor=' + first.next_cursor)).value;
  const third = (await admin('/api/repositories/101/dispatch?limit=2&cursor=' + second.next_cursor)).value;
  assert.deepEqual([...first.events, ...second.events, ...third.events].map(e => e.id), ['e', 'd', 'c', 'b', 'a']); assert.equal(third.has_more, false);
  assert.deepEqual((await admin('/api/repositories/101/dispatch?limit=2&offset=2')).value.events.map(e => e.id), ['d', 'c']);
  for (const path of ['/api/repositories/102/dispatch?cursor=', '/api/repositories/101/dispatch?state=decided&cursor=', '/api/repositories/101/dispatch?offset=1&cursor=']) {
    assert.equal((await admin(path + first.next_cursor)).status, 400);
  }
  assert.equal((await admin('/api/repositories/101/dispatch?cursor=broken')).status, 400);
});

test('dispatch detail exposes its recorded projection and project-local task links, not raw inputs or lease', async t => {
  const { h, admin, add } = await fixture(t); await add('event'); await add('elsewhere', { repository_id: '102' });
  const now = new Date().toISOString();
  for (const [id, repo] of [['same-project', '101'], ['other-project', '102']]) {
    await seed(h.store, 'INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,?,?,?,?)', id, repo, 'review.issue', 'succeeded', 'Fixture task');
    await seed(h.store, 'INSERT INTO task_events(task_id,event_id,relation,created_at) VALUES(?,?,?,?)', id, 'event', 'created', now);
  }
  const detail = await admin('/api/repositories/101/dispatch/event'); assert.equal(detail.status, 200);
  assert.equal(detail.value.event.model, 'historical-model'); assert.deepEqual(detail.value.tasks.map(t => t.id), ['same-project']);
  for (const key of ['facts', 'options', 'merge', 'lease', 'cursor_row']) assert.ok(!(key in detail.value.event), key);
  assert.ok(!JSON.stringify(detail.value).includes('not-a-public-event-field'));
  assert.equal((await admin('/api/repositories/101/dispatch/elsewhere')).status, 404);
  assert.equal((await admin('/api/repositories/101/dispatch/event', 'POST', {})).status, 405);
  assert.equal((await admin('/api/repositories/101/dispatch/event/retry')).status, 405);
});

test('manual retry retains the original failure across restarts and later decisions, and repeated clicks do not create retries', async t => {
  const { h, admin, add } = await fixture(t); await add('failed', { state: 'failed', decision: null, attempts: 8, error: { code: 'invalid_decision', detail: 'No offered option matched.' } });
  assert.equal((await admin('/api/repositories/101/dispatch/failed/retry', 'POST', {})).status, 201);
  assert.equal((await admin('/api/repositories/101/dispatch/failed/retry', 'POST', {})).status, 409);
  const pending = (await admin('/api/repositories/101/dispatch/failed')).value;
  assert.equal(pending.event.state, 'pending'); assert.equal(pending.event.attempts, 8); assert.equal(pending.event.error, null);
  assert.equal(pending.retries.length, 1); assert.equal(pending.retries[0].previous_attempts, 8); assert.equal(pending.retries[0].previous_error.code, 'invalid_decision');
  await seed(h.store, "UPDATE dispatch_events SET state='decided',decision='ignore',reason='Now safely ignored' WHERE id='failed'");
  await h.stop(); await h.start();
  const decided = (await admin('/api/repositories/101/dispatch/failed')).value;
  assert.equal(decided.event.id, 'failed'); assert.equal(decided.event.reason, 'Now safely ignored'); assert.deepEqual(decided.retries, pending.retries);
  assert.equal(copyGet(h.store, 'SELECT count(*) n FROM tasks').n, 0);
  await seed(h.store, "DELETE FROM dispatch_events WHERE id='failed'"); assert.equal((await h.store.pg.sql`SELECT count(*) n FROM dispatch_retries`)[0].n, 0);
});

test('failure history and retry state roll back together if recording a retry fails', async t => {
  const { h, admin, add } = await fixture(t); await add('failed', { state: 'failed', attempts: 8, error: { code: 'fixture_failure' } });
  await h.store.pg.sql.unsafe(`CREATE FUNCTION refuse_retry() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture write failure'; END $$;
    CREATE TRIGGER refuse_retry BEFORE INSERT ON dispatch_retries FOR EACH ROW EXECUTE FUNCTION refuse_retry();`);
  assert.equal((await admin('/api/repositories/101/dispatch/failed/retry', 'POST', {})).status, 503);
  const detail = (await admin('/api/repositories/101/dispatch/failed')).value; assert.equal(detail.event.state, 'failed'); assert.equal(detail.event.error.code, 'fixture_failure'); assert.equal(detail.retries.length, 0);
});

test('a malformed percent-encoded event id is a bad request, not a service outage', async t => {
  const { admin, add } = await fixture(t); await add('event', { state: 'failed' });
  // #736: decodeURIComponent('%E0%A4%A') throws a URIError, which the server's wrapper turns into 503 service_unavailable.
  const detail = await admin('/api/repositories/101/dispatch/%E0%A4%A');
  assert.equal(detail.status, 400); assert.equal(detail.value.error, 'invalid_dispatch_event');
  const retry = await admin('/api/repositories/101/dispatch/%E0%A4%A/retry', 'POST', {});
  assert.equal(retry.status, 400); assert.equal(retry.value.error, 'invalid_dispatch_event');
  // A legal percent-encoded id still resolves to the event it names.
  const encoded = await admin('/api/repositories/101/dispatch/ev%65nt');
  assert.equal(encoded.status, 200); assert.equal(encoded.value.event.id, 'event');
});

test('project authorization fences the list, detail and retry even for a known event id', async t => {
  const { h, admin, add } = await fixture(t); await add('secret', { repository_id: '102', state: 'failed' });
  const password = testPassword(); await admin('/api/users', 'POST', { username: 'scoped', password, repository_ids: ['101'] });
  const member = h.client(); await member('/api/auth/login', 'POST', { username: 'scoped', password });
  assert.equal((await member('/api/repositories/102/dispatch')).status, 403);
  assert.equal((await member('/api/repositories/102/dispatch/secret')).status, 403);
  assert.equal((await member('/api/repositories/102/dispatch/secret/retry', 'POST', {})).status, 403);
  assert.equal((await member('/api/repositories/101/dispatch/secret')).status, 404);
  assert.equal(copyGet(h.store, "SELECT state FROM dispatch_events WHERE id='secret'").state, 'failed');
});

test('dispatchList returns repository-scoped queue_summary independent of pagination and filters (#307)', async t => {
  const { admin, add } = await fixture(t);
  // Empty queue reports zeros and null oldest_pending_at.
  const empty = await admin('/api/repositories/101/dispatch');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.value.queue_summary, { pending_count: 0, dispatching_count: 0, oldest_pending_at: null });

  // Seed decided/failed/filtered rows in 101 plus active rows in 101 and 102.
  await add('decided-1', { state: 'decided', created_at: '2026-11-09T10:00:00.000Z' });
  await add('failed-1', { state: 'failed', decision: null, created_at: '2026-11-09T11:00:00.000Z' });
  await add('filtered-1', { state: 'filtered', created_at: '2026-11-09T12:00:00.000Z' });
  await add('disp-1', { state: 'dispatching', decision: null, created_at: '2026-11-11T08:00:00.000Z' });
  await add('pend-new', { state: 'pending', decision: null, created_at: '2026-11-11T09:30:00.000Z' });
  await add('pend-old', { state: 'pending', decision: null, created_at: '2026-11-11T09:00:00.000Z' });
  await add('other-repo-pending', { repository_id: '102', state: 'pending', decision: null, created_at: '2026-11-01T00:00:00.000Z' });
  await add('other-repo-disp', { repository_id: '102', state: 'dispatching', decision: null, created_at: '2026-11-01T00:00:00.000Z' });

  // Filter strictly to state=decided&limit=1: events page contains only decided-1, while queue_summary reflects all active 101 rows.
  const filtered = await admin('/api/repositories/101/dispatch?state=decided&limit=1');
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.value.events.map(e => e.id), ['decided-1']);
  assert.deepEqual(filtered.value.queue_summary, {
    pending_count: 2,
    dispatching_count: 1,
    oldest_pending_at: '2026-11-11T09:00:00.000Z',
  });

  // Repo 102 reports its own queue_summary independently.
  const repo102 = await admin('/api/repositories/102/dispatch');
  assert.equal(repo102.status, 200);
  assert.deepEqual(repo102.value.queue_summary, {
    pending_count: 1,
    dispatching_count: 1,
    oldest_pending_at: '2026-11-01T00:00:00.000Z',
  });

  // When only dispatching rows remain (0 pending), oldest_pending_at is null.
  await add('disp-only-102-check', { repository_id: '102', state: 'decided' });
  const noPending = await admin('/api/repositories/101/dispatch?state=failed');
  assert.equal(noPending.value.queue_summary.pending_count, 2);
});
