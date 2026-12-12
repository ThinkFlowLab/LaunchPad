import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Database } from '../../../../dist/db/database.js';
import { Store } from '../../../../dist/storage/database.js';
import { ChannelService } from '../../../../dist/channels/service.js';
import { randomId } from '../../../../dist/core/security.js';
import { channelFixture, boundGroup, privateChat, repositoryAssistant, credentials, envelope, post } from '../../../fixtures/channel-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';

// Two control-plane processes on one PostgreSQL database: the harness and a peer with its own connections and SQLite
// copies. The peer runs no timers; each test races one claim through both and checks that exactly one wins.
async function peerChannels(f) {
  const options = f.h.store.pg.pool.options;
  const database = new Database({ url: process.env.BOT_TEST_DATABASE_URL.replace(/\/[^/]*$/, '/' + options.database),
    applicationName: 'bot-test-channels-peer', max: 4 });
  const store = await Store.open(':memory:', f.h.key, { database });
  // A management stand-in: the peer must not take over the harness agent's incoming-message hooks.
  const service = new ChannelService(store, { service: f.service.management.service, onboarding: { apply: { requests: {} } } }, f.service.options);
  return { store, service, close: async () => { service.close(); await service.drain(); await store.closeAsync(); await database.close(); } };
}
/** Holds each row write on `on` (e.g. 'INSERT ON channel_inbox') for a moment, so that two racing writers overlap. */
async function pgDelay(store, name, on, seconds = 0.3) {
  await store.pg.sql.unsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_sleep(${seconds}); RETURN NEW; END$$;
    CREATE TRIGGER ${name} BEFORE ${on} FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  return () => store.pg.sql.unsafe(`DROP TRIGGER ${name} ON ${on.split(' ON ')[1]}; DROP FUNCTION ${name}()`);
}
function signed(data) {
  const raw = JSON.stringify(data), timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomId();
  return { headers: { 'x-lark-request-timestamp': timestamp, 'x-lark-request-nonce': nonce,
    'x-lark-signature': createHash('sha256').update(timestamp + nonce + credentials.encrypt_key + raw).digest('hex') }, body: Buffer.from(raw) };
}

test('a Feishu event delivered to two processes at once is accepted once and recorded once', async t => {
  const f = await channelFixture(t), peer = await peerChannels(f);
  try {
    // Too old to answer: both deliveries only record it, so no turn starts on either side.
    const event = envelope('同一事件的两次投递', { message: { create_time: String(Date.now() - 3600000) } }), { headers, body } = signed(event);
    const undelay = await pgDelay(f.h.store, 'channel_inbox_slow', 'INSERT ON channel_inbox');
    // Both pass the duplicate lookup before either insert commits; the inbox key decides.
    const [first, second] = await Promise.all([post(f.h, f.id, event), peer.service.receiveHTTP(f.id, headers, body)]);
    await undelay();
    assert.equal(first.status, 200);
    const receipts = [first.value, second];
    assert.equal(receipts.filter(r => r.duplicate).length, 1);
    assert.equal(receipts[0].operation_id, receipts[1].operation_id);
    const [{ count }] = await f.h.store.pg.sql`SELECT count(*)::int AS count FROM channel_inbox WHERE connector_id=${f.id} AND event_id=${event.header.event_id}`;
    assert.equal(count, 1);
    const [{ messages }] = await f.h.store.pg.sql`SELECT count(*)::int AS messages FROM channel_messages WHERE message_id=${event.event.message.message_id}`;
    assert.equal(messages, 1);
  } finally { await peer.close(); }
});

test('of two senders taking one outbox row, one sends; another takes it only after the lease lapses', async t => {
  const f = await channelFixture(t), peer = await peerChannels(f);
  try {
    // Due an hour from now, so that the harness's own tick leaves it alone; the claims pass that time.
    const due = Date.now() + 3600000, id = 'race-outbox';
    await seed(f.h.store, "INSERT INTO channel_outbox(id,connector_id,idempotency_key,payload,state,next_attempt,created_at) VALUES(?,?,?,'{}','queued',?,?)",
      id, f.id, 'race-outbox-key', due, Date.now());
    const undelay = await pgDelay(f.h.store, 'channel_outbox_slow', 'UPDATE ON channel_outbox');
    const claims = await Promise.all([f.service.claimOutbox(id, due), peer.service.claimOutbox(id, due)]);
    assert.equal(claims.filter(Boolean).length, 1);
    const [row] = await f.h.store.pg.sql`SELECT state,attempts,next_attempt FROM channel_outbox WHERE id=${id}`;
    assert.deepEqual([row.state, Number(row.attempts)], ['sending', 1]);
    assert.ok(Number(row.next_attempt) > due);
    // Within the lease no one else takes it; a sender that died leaves it to exactly one other sender afterwards.
    assert.equal(await peer.service.claimOutbox(id, due + 1000), undefined);
    const lapsed = Number(row.next_attempt);
    const again = await Promise.all([f.service.claimOutbox(id, lapsed), peer.service.claimOutbox(id, lapsed)]);
    await undelay();
    assert.equal(again.filter(Boolean).length, 1);
    assert.equal(Number((await f.h.store.pg.sql`SELECT attempts FROM channel_outbox WHERE id=${id}`)[0].attempts), 2);
  } finally { await peer.close(); }
});

test('of two workers claiming one history sync job, one holds the lease until it expires', async t => {
  const f = await channelFixture(t), chat = await privateChat(f), peer = await peerChannels(f);
  try {
    const due = Date.now() + 3600000, id = 'race-sync';
    await seed(f.h.store, `INSERT INTO channel_sync_jobs(id,chat_id,container_type,container_id,state,start_time,end_time,next_attempt,updated_at)
      VALUES(?,?,'thread','omt_race','pending',0,?,?,?)`, id, chat.id, due, due, Date.now());
    const undelay = await pgDelay(f.h.store, 'channel_sync_slow', 'UPDATE ON channel_sync_jobs');
    const claims = await Promise.all([f.service.historySync.claim(id, due), peer.service.historySync.claim(id, due)]);
    const lease = claims.find(Boolean);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(lease.state, 'running');
    assert.equal(await peer.service.historySync.claim(id, due + 1000), undefined);
    const lapsed = Number(lease.lease_until);
    const next = (await Promise.all([f.service.historySync.claim(id, lapsed), peer.service.historySync.claim(id, lapsed)])).filter(Boolean);
    await undelay();
    assert.equal(next.length, 1);
    assert.notEqual(next[0].lease_token, lease.lease_token);
  } finally { await peer.close(); }
});

test('of two processes running one group message, one claims the turn and the other refuses or replays it', async t => {
  const f = await channelFixture(t);
  await repositoryAssistant(f);
  const chat = await boundGroup(f);
  f.modelState.respond = async (_body, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '收到' } }], usage: { prompt_tokens: 12, completion_tokens: 4 } }));
  };
  const peer = await peerChannels(f);
  try {
    const turn = async service => ({ chat, binding: (await service.serviceBindings.active(chat.id)), source_message: 'race-source', request: '并发的同一条消息', allowSilence: false });
    const undelay = await pgDelay(f.h.store, 'channel_turn_slow', 'INSERT ON channel_service_turns');
    const [ours, theirs] = await Promise.all([turn(f.service), turn(peer.service)]);
    const results = await Promise.allSettled([f.service.serviceSessions.run(ours), peer.service.serviceSessions.run(theirs)]);
    await undelay();
    const rows = await f.h.store.pg.sql`SELECT id,state FROM channel_service_turns WHERE chat_id=${chat.id} AND source_message='race-source'`;
    assert.equal(rows.length, 1, JSON.stringify(results.map(r => r.reason?.message ?? r.value?.message)));
    const won = results.filter(r => r.status === 'fulfilled' && !r.value.replayed);
    const lost = results.filter(r => r.status === 'rejected' ? r.reason?.code === 'conversation_turn_not_replayable' : r.value.replayed);
    assert.equal(won.length, 1, JSON.stringify(results.map(r => r.reason?.message ?? r.value?.message)));
    assert.equal(lost.length, 1, JSON.stringify(results.map(r => r.status === 'rejected' ? r.reason?.code : r.value.replayed)));
    assert.equal(won[0].value.id, rows[0].id);
    assert.equal(rows[0].state, 'completed');
  } finally { await peer.close(); }
});
