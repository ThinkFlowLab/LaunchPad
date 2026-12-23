import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../../../../dist/db/database.js';
import { ManagementService } from '../../../../dist/management/service.js';
import { ManagementAgent } from '../../../../dist/management/agent.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { ChannelService } from '../../../../dist/channels/service.js';
import { ScheduleService } from '../../../../dist/schedules/service.js';
import { Scheduler } from '../../../../dist/schedules/worker.js';
import { defaultLimits } from '../../../../dist/schedules/types.js';
import { randomId } from '../../../../dist/core/security.js';
import { channelFixture, privateChat, registerDestination } from '../../../fixtures/channel-fixture.mjs';
import { openStore, seed, storeDatabaseUrl } from '../../../fixtures/store.mjs';

// Two control planes share the schedules and notifications in PostgreSQL (design/postgresql W7): a due occurrence is
// made, claimed and run once, a notification is claimed and sent once, and a subscription change that commits before a
// send stops it, whichever plane sends. Each "other plane" is a second Store on the same database, with its own pool.

const target = { project_id: '101' };
async function command(f, operation, args) {
  const { value } = await f.admin('/api/management/query', 'POST', { operation: 'list_schedules', target, arguments: {} });
  const key = randomId();
  return f.admin('/api/management/commands', 'POST', { operation, target, arguments: args, expected_revision: value.revision,
    idempotency_key: key, source_conversation: 'schedule-race', source_message: key });
}
const registerFixture = service => service.register('fixture.run', { capability: 'tasks.read', dispatch: (trigger, _actor, guard) => { guard(); return { run_id: trigger.run_id, state: 'succeeded' }; } });
const subscription = f => ({ name: '失败通知', destination_id: f.destination, events: ['task.failed'], projects: ['101'], aggregate_ms: 0, timezone: 'UTC', enabled: true });

async function fixture(t) {
  let now = Date.now(), worker;
  const f = await channelFixture(t, { schedules: { clock: () => now, automatic: false }, onSchedules: s => { worker = s; registerFixture(s.service); } });
  now = Date.now(); f.worker = worker; f.now = () => now; f.advance = ms => { now += ms; };
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  f.chat = await privateChat(f); f.destination = await registerDestination(f.admin, f.chat);
  f.create = async () => {
    const plan = { name: '竞争计划', kind: 'personal', actor_id: f.principal, owner_id: f.principal, maintainer_id: f.principal, workflow: 'fixture.run', parameters: {},
      timezone: 'UTC', interval_ms: 60000, start_at: f.now() + 60000, enabled: true, misfire: 'skip', grace_ms: 60000, limits: { ...defaultLimits } };
    const r = await command(f, 'schedule.register', { plan }); assert.equal(r.value.state, 'succeeded', JSON.stringify(r.value)); return r.value.result.schedule;
  };
  f.subscribe = async () => {
    const r = await command(f, 'notification.register', { subscription: subscription(f) }); assert.equal(r.value.state, 'succeeded', JSON.stringify(r.value));
    return r.value.result.subscription;
  };
  f.failure = () => {
    const key = 'race:' + randomId();
    return f.h.store.pg.sql`INSERT INTO channel_event_feed(event_key,project_id,event_type,dedup_key,incident,payload,created_at)
      VALUES(${key},'101','task.failed',${key},${'task:' + randomId()},'{}',${f.now()})`;
  };
  f.count = async (table, where = f.h.store.pg.sql``) => Number((await f.h.store.pg.sql`SELECT count(*) AS n FROM ${f.h.store.pg.sql(table)} ${where}`)[0].n);
  return f;
}
/** The scheduler of another control plane: its own Store and connections on the same database. */
async function otherPlane(f, t, transport) {
  const store = await openStore(f.h.database, f.h.key), management = new ManagementService(store, new RuleService(store), new TaskCommands(store));
  const channels = new ChannelService(store, new ManagementAgent(store, management), { origin: 'https://console.example.test', fetch: f.wire.fetch });
  const service = new ScheduleService(store, management, channels, f.now), worker = new Scheduler(service, transport);
  registerFixture(service);
  t.after(async () => { await worker.close(); await store.closeAsync(); });
  return worker;
}
/** A transaction on a connection of its own that runs `statements` and stays open until the returned release commits it. */
async function hold(f, statements) {
  const database = new Database({ url: storeDatabaseUrl(f.h.database), applicationName: 'bot-test-schedule-peer', max: 1, log: () => {} });
  let release, ready;
  const gate = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { ready = resolve; });
  const done = database.transaction(async sql => { await statements(sql); ready(); await gate; });
  await Promise.race([started, done]);
  return async () => { release(); await done; await database.close(); };
}

test('two control planes firing one due occurrence make it once, claim it once and run one business run', async t => {
  const f = await fixture(t); await f.create(); f.advance(60000);
  const a = f.worker, b = await otherPlane(f, t);
  await Promise.all([a.produce(), b.produce(), a.produce(), b.produce()]);
  assert.equal(await f.count('schedule_occurrences'), 1);
  // A claim in progress on the other plane (its row locked) is skipped: neither waited for nor taken a second time.
  const release = await hold(f, sql => sql`SELECT id FROM schedule_occurrences FOR UPDATE`);
  assert.equal(await b.claimOccurrence(), null);
  await release();
  const claims = await Promise.all([a.claimOccurrence(), b.claimOccurrence()]), claim = claims.find(Boolean);
  assert.equal(claims.filter(Boolean).length, 1, JSON.stringify(claims));
  // A replayed dispatch on either plane finds the lease or the business run already there.
  await Promise.all([a.dispatch(claim), b.dispatch(claim), a.tick(), b.tick()]);
  assert.equal(await f.count('schedule_business_runs'), 1);
  const [row] = await f.h.store.pg.sql`SELECT state, attempts FROM schedule_occurrences`;
  assert.deepEqual({ ...row }, { state: 'succeeded', attempts: 1 });
  assert.equal(Number((await f.h.store.pg.sql`SELECT runs FROM schedule_usage WHERE scope='schedule'`)[0].runs), 1);
});

test('a due notification is claimed and sent once when two control planes compete for it', async t => {
  const f = await fixture(t); await f.subscribe(); await f.failure(); await f.worker.fanout();
  let sends = 0;
  const transport = { send: async (_row, guard) => { guard(); sends++; return 'om_' + sends; } };
  const a = await otherPlane(f, t, transport), b = await otherPlane(f, t, transport);
  const release = await hold(f, sql => sql`SELECT id FROM notification_outbox FOR UPDATE`);
  assert.equal(await a.claimNotification(), null);
  await release();
  const claims = await Promise.all([a.claimNotification(), b.claimNotification()]);
  assert.equal(claims.filter(Boolean).length, 1, JSON.stringify(claims));
  await (claims[0] ? a.send(claims[0]) : b.send(claims[1]));
  await Promise.all([a.tick(), b.tick()]);
  assert.equal(sends, 1);
  const [row] = await f.h.store.pg.sql`SELECT state, attempts, remote_message_id FROM notification_outbox`;
  assert.deepEqual({ ...row }, { state: 'sent', attempts: 1, remote_message_id: 'om_1' });
  assert.equal(await f.count('notification_attempts'), 1);
});

test('a subscription change still in its transaction keeps the claim off its queued notification, which it then blocks', async t => {
  const f = await fixture(t), sub = await f.subscribe(); await f.failure(); await f.worker.fanout();
  let sends = 0;
  const worker = await otherPlane(f, t, { send: async (_row, guard) => { guard(); sends++; return 'om'; } });
  // As subscriptionCommand changes it: the unified subscription first, then its queued notifications.
  const release = await hold(f, async sql => {
    await sql`SELECT id FROM channel_event_subscriptions WHERE id=${sub.id} FOR UPDATE`;
    await sql`UPDATE channel_event_subscriptions SET revision=revision+1,state='paused' WHERE id=${sub.id}`;
    await sql`UPDATE notification_outbox SET state='blocked',last_error='subscription_revoked_or_changed' WHERE subscription_id=${sub.id} AND state IN ('pending','retry')`;
  });
  assert.equal(await worker.claimNotification(), null);
  await release();
  assert.equal(await worker.claimNotification(), null);
  assert.equal(sends, 0);
  assert.deepEqual({ ...(await f.h.store.pg.sql`SELECT state, last_error FROM notification_outbox`)[0] }, { state: 'blocked', last_error: 'subscription_revoked_or_changed' });
});

test('a subscription change that commits after the claim stops the send on the other control plane', async t => {
  const f = await fixture(t), sub = await f.subscribe(); await f.failure(); await f.worker.fanout();
  let sends = 0;
  const worker = await otherPlane(f, t, { send: async (_row, guard) => { guard(); sends++; return 'om'; } });
  const claim = await worker.claimNotification(); assert.ok(claim);
  // The change commits on the first plane; the claimed notification is no longer queued, so the change leaves it be.
  const changed = await command(f, 'subscription.update', { id: sub.id, revision: sub.revision, subscription: { ...subscription(f), name: '改过的通知' } });
  assert.equal(changed.value.state, 'succeeded', JSON.stringify(changed.value));
  await worker.send(claim);
  assert.equal(sends, 0);
  assert.deepEqual({ ...(await f.h.store.pg.sql`SELECT state, last_error FROM notification_outbox`)[0] }, { state: 'blocked', last_error: 'subscription_revoked_or_changed' });
});

test('fan-out waits for an event still being written, so the cursor never passes it, and background polling never causes lock-queue inversion', async t => {
  const f = await fixture(t), sub = await f.subscribe();
  for (const id of ['t-slow', 't-fast']) await seed(f.h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES(?,'101','task.request','running',?)", id, id);
  // The slow task's failure takes the earlier sequence and holds the shared feed lock until release().
  const release = await hold(f, sql => sql`UPDATE tasks SET status='failed' WHERE id='t-slow'`);
  // Trigger background non-blocking fan-out probes from both consumers right between t-slow and t-fast:
  // previously a blocking exclusive advisory lock queued t-fast behind the poller, creating a 60s deadlock.
  await Promise.all([
    f.service.eventSubscriptions.fanOut({ waitForWriters: false }),
    f.worker.fanout({ waitForWriters: false }),
  ]);
  // t-fast must acquire the shared lock and commit immediately without waiting on any poller.
  await f.h.store.pg.sql`UPDATE tasks SET status='failed' WHERE id='t-fast'`;
  // Explicit fanout() retries non-blockingly until t-slow commits, so its cursor never passes t-slow.
  const fanning = f.worker.fanout();
  await new Promise(resolve => setTimeout(resolve, 100));
  await release(); await fanning;
  const incidents = (await f.h.store.pg.sql`SELECT incident FROM notification_outbox ORDER BY incident`).map(row => row.incident);
  assert.deepEqual(incidents, ['task:t-fast', 'task:t-slow']);
  const [{ feedCursor, lastTaskFailed }] = await f.h.store.pg.sql`SELECT
    (SELECT sequence FROM event_feed_cursors WHERE consumer_id = ${'notification_subscriptions:' + sub.id}) AS "feedCursor",
    (SELECT max(id) FROM channel_event_feed WHERE event_type = 'task.failed') AS "lastTaskFailed"`;
  assert.ok(Number(feedCursor) >= Number(lastTaskFailed));
});
