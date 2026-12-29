import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformAlertTracker } from '../../../../dist/core/platform-alerts.js';
import { channelAll, channelGet } from '../../../../dist/channels/repo.js';
import { bindFixture, channelFixture, privateChat, until } from '../../../fixtures/channel-fixture.mjs';
import { testPassword } from '../../../fixtures/helpers.mjs';
import { auditAll } from '../../../fixtures/identity-copies.mjs';
import { seed } from '../../../fixtures/store.mjs';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
const base = Date.parse('2026-12-29T01:00:00.000Z');

/** A tracker as a freshly started process has it: nothing of an earlier incident is remembered. */
const startTracker = (f, alertKey = 'slow_sql_storm') => {
  const logs = [];
  const tracker = new PlatformAlertTracker({
    alertKey, category: 'slow_sql', title: alertKey, store: f.h.store, log: (_level, line) => logs.push(line),
    auditAlertAction: `test.${alertKey}.alert`, auditRecoveredAction: `test.${alertKey}.recovered`,
    notifier: payload => f.service.notifyPlatformAlert(payload),
  });
  const check = (breached, at) => tracker.evaluate({
    nowMs: base + at, breached, reasons: breached ? ['slow'] : [], summary: breached ? 'slow' : null,
    formatAlert: ongoingMs => `${alertKey} alert at ${at / MINUTE} ongoing ${ongoingMs / MINUTE}`,
    formatRecovered: () => `${alertKey} recovered at ${at / MINUTE}`,
    formatAlertLog: () => 'alert', formatRecoveredLog: () => 'recovered',
  });
  return { tracker, logs, check };
};
/** What the person's private chat was sent, one short line per message, once every queued alert is settled. */
const received = async (f, chat) => {
  await until(async () => !(await channelAll(f.h.store, "SELECT 1 FROM channel_outbox WHERE idempotency_key LIKE 'platform-alert:%' AND state NOT IN ('sent','failed')")).length);
  return f.wire.sent.filter(s => s.receive_id === chat).map(s => /[a-z_]+ (?:alert|recovered) at \d+(?: ongoing \d+)?/.exec(JSON.stringify(s.content))[0]);
};
/** A second super administrator with a private chat of their own. */
const secondAdmin = async f => {
  const password = testPassword();
  assert.equal((await f.admin('/api/users', 'POST', { username: 'second-admin', password, repository_ids: ['101'] })).status, 201);
  const client = f.h.client();
  await client('/api/auth/login', 'POST', { username: 'second-admin', password });
  const id = (await client('/api/auth/me')).value.id;
  await seed(f.h.store, "UPDATE users SET role='super_admin' WHERE id=?", id);
  await bindFixture(f.h, f.id, id, 'ou_bob');
  await privateChat(f, 'ou_bob', id, 'oc_bob');
  return { client, id };
};

test('the same kind of alert reaches a person once per interval, across incidents and restarts, and only a pushed one is followed by its recovery', async t => {
  const f = await channelFixture(t);
  await privateChat(f, 'ou_alice', f.principal, 'oc_alice');
  const first = startTracker(f);

  // Raised, recovered, raised and recovered again within minutes: only the first incident is pushed.
  assert.equal(await first.check(true, 0), 'alerted');
  assert.equal(await first.check(false, 6 * MINUTE), 'recovered');
  assert.equal(await first.check(true, 7 * MINUTE), 'alerted');
  assert.equal(first.tracker.isAlerting, true, 'the console still shows a limited alert as active');
  assert.equal(await first.check(false, 12 * MINUTE), 'recovered');
  assert.deepEqual(await received(f, 'oc_alice'), ['slow_sql_storm alert at 0 ongoing 0', 'slow_sql_storm recovered at 6']);
  assert.deepEqual(first.logs, ['alert', 'recovered', 'alert', 'recovered'], 'the log keeps every incident');
  assert.equal((await auditAll(f.h.store, "SELECT action FROM audit WHERE action LIKE 'test.slow_sql_storm.%'")).length, 4, 'so does the audit');

  // Another kind of alert has its own interval.
  await startTracker(f, 'event_loop_stall').check(true, 13 * MINUTE);
  assert.equal((await received(f, 'oc_alice')).at(-1), 'event_loop_stall alert at 13 ongoing 0');

  // A restarted process raises the alert as a new incident. It stays quiet until four hours after the last push, and
  // then tells the person how long the incident has lasted.
  const restarted = startTracker(f);
  assert.equal(await restarted.check(true, HOUR), 'alerted');
  for (let at = HOUR + 30 * MINUTE; at < 4 * HOUR; at += 30 * MINUTE) assert.equal(await restarted.check(true, at), 'reminded');
  assert.equal((await received(f, 'oc_alice')).length, 3);
  await restarted.check(true, 4 * HOUR);
  assert.equal((await received(f, 'oc_alice')).at(-1), 'slow_sql_storm alert at 240 ongoing 180');

  // The next push of the ongoing incident comes another four hours later, and its recovery once.
  for (let at = 4 * HOUR + 30 * MINUTE; at < 8 * HOUR; at += 30 * MINUTE) await restarted.check(true, at);
  assert.equal((await received(f, 'oc_alice')).length, 4);
  await restarted.check(true, 8 * HOUR);
  await restarted.check(false, 8 * HOUR + MINUTE);
  assert.deepEqual((await received(f, 'oc_alice')).slice(4), ['slow_sql_storm alert at 480 ongoing 420', 'slow_sql_storm recovered at 481']);
});

test('a super administrator turns the pushes off for themselves only, and a queued alert is held back too', async t => {
  const f = await channelFixture(t);
  await privateChat(f, 'ou_alice', f.principal, 'oc_alice');
  const bob = await secondAdmin(f);
  const settings = await f.admin('/api/channels/platform-alerts');
  assert.deepEqual([settings.status, settings.value], [200, { receive: true, reachable: true, interval_ms: 4 * HOUR }]);

  assert.deepEqual((await f.admin('/api/channels/platform-alerts', 'PUT', { receive: false })).value, { receive: false, reachable: true, interval_ms: 4 * HOUR });
  assert.equal((await bob.client('/api/channels/platform-alerts')).value.receive, true, 'the other administrator is untouched');
  // Clearing the personal profile does not turn the pushes back on.
  const profile = (await f.admin('/api/me/profile', 'PUT', { revision: '0', patch: { address: 'Alice' } })).value;
  assert.equal((await f.admin('/api/me/profile?revision=' + profile.revision, 'DELETE', {})).status, 200);
  assert.equal((await f.admin('/api/channels/platform-alerts')).value.receive, false);

  const slow = startTracker(f);
  await slow.check(true, 0);
  await slow.check(false, 6 * MINUTE);
  assert.deepEqual(await received(f, 'oc_bob'), ['slow_sql_storm alert at 0 ongoing 0', 'slow_sql_storm recovered at 6']);
  assert.deepEqual(await received(f, 'oc_alice'), []);

  // Turned on again, the next incident is pushed: nothing was pushed to her before, so no interval is running.
  await f.admin('/api/channels/platform-alerts', 'PUT', { receive: true });
  await slow.check(true, 10 * MINUTE);
  assert.deepEqual(await received(f, 'oc_alice'), ['slow_sql_storm alert at 10 ongoing 0']);
  assert.equal((await received(f, 'oc_bob')).length, 2, 'his interval still runs');

  // An alert that is already queued when she turns the pushes off is not sent.
  clearInterval(f.service.timer);
  await startTracker(f, 'event_loop_stall').check(true, 20 * MINUTE);
  await f.admin('/api/channels/platform-alerts', 'PUT', { receive: false });
  await f.service.tick();
  assert.equal((await received(f, 'oc_alice')).length, 1);
  assert.equal((await received(f, 'oc_bob')).at(-1), 'event_loop_stall alert at 20 ongoing 0');
  const dropped = await channelAll(f.h.store, "SELECT last_error FROM channel_outbox WHERE idempotency_key LIKE 'platform-alert:event_loop_stall:%' AND state='failed'");
  assert.deepEqual(dropped.map(row => row.last_error), ['platform_alert_turned_off']);
  assert.deepEqual((await auditAll(f.h.store, "SELECT action FROM audit WHERE action LIKE 'platform_alert.push.%' ORDER BY rowid")).map(row => row.action),
    ['platform_alert.push.disabled', 'platform_alert.push.enabled', 'platform_alert.push.disabled']);
});

test('an alert Feishu refused does not start the interval and is not followed by a recovery', async t => {
  const f = await channelFixture(t);
  await privateChat(f, 'ou_alice', f.principal, 'oc_alice');
  clearInterval(f.service.timer);
  const slow = startTracker(f);
  let refuse = true;
  f.wire.state.sendHandler = async () => refuse ? Response.json({ code: 230002, msg: 'fixture refusal' }, { status: 400 }) : null;

  const outbox = kind => channelGet(f.h.store, "SELECT state,last_error FROM channel_outbox WHERE idempotency_key LIKE ?", `platform-alert:%:${kind}:%`);

  // A recovery waits while its alert is still being retried.
  await slow.check(true, 0);
  await slow.check(false, 6 * MINUTE);
  await f.service.tick();
  assert.equal((await outbox('alert')).state, 'retry');
  assert.deepEqual(await outbox('recovered'), { state: 'retry', last_error: 'platform_alert_pending' });
  // The alert's last attempt fails, and the recovery is dropped with it.
  await f.h.store.pg.sql`UPDATE channel_outbox SET next_attempt = 0, attempts = CASE WHEN idempotency_key LIKE '%:alert:%' THEN 4 ELSE attempts END WHERE state = 'retry'`;
  await f.service.tick();
  assert.equal((await outbox('alert')).state, 'failed');
  assert.deepEqual(await outbox('recovered'), { state: 'failed', last_error: 'platform_alert_not_delivered' });

  refuse = false;
  await slow.check(true, 10 * MINUTE);
  await f.service.tick();
  assert.deepEqual(await received(f, 'oc_alice'), ['slow_sql_storm alert at 10 ongoing 0']);
});

test('a reminder Feishu refused does not cost the person the recovery of the alert they were sent', async t => {
  const f = await channelFixture(t);
  await privateChat(f, 'ou_alice', f.principal, 'oc_alice');
  clearInterval(f.service.timer);
  const slow = startTracker(f);
  let refuse = false;
  f.wire.state.sendHandler = async () => refuse ? Response.json({ code: 230002, msg: 'fixture refusal' }, { status: 400 }) : null;
  const recovery = () => channelGet(f.h.store, "SELECT state,last_error FROM channel_outbox WHERE idempotency_key LIKE 'platform-alert:%:recovered:%'");

  await slow.check(true, 0);
  await f.service.tick();
  refuse = true;
  await slow.check(true, 4 * HOUR);
  await slow.check(false, 4 * HOUR + MINUTE);
  await f.service.tick();
  // The recovery must not overtake a reminder that may still arrive.
  assert.deepEqual(await recovery(), { state: 'retry', last_error: 'platform_alert_pending' });

  // The reminder's last attempt fails. The first alert did arrive, so its recovery follows.
  await f.h.store.pg.sql`UPDATE channel_outbox SET next_attempt = 0, attempts = 4 WHERE state = 'retry' AND idempotency_key LIKE '%:alert:%'`;
  await f.service.tick();
  refuse = false;
  await f.h.store.pg.sql`UPDATE channel_outbox SET next_attempt = 0 WHERE state = 'retry'`;
  await f.service.tick();
  assert.deepEqual(await received(f, 'oc_alice'), ['slow_sql_storm alert at 0 ongoing 0', 'slow_sql_storm recovered at 241']);
});

test('the switch belongs to super administrators, takes one boolean, and says when no push can reach the caller', async t => {
  const f = await channelFixture(t), path = '/api/channels/platform-alerts', password = testPassword();
  await f.admin('/api/users', 'POST', { username: 'project-member', password, repository_ids: ['101'] });
  const member = f.h.client();
  await member('/api/auth/login', 'POST', { username: 'project-member', password });
  assert.equal((await f.h.client()(path)).status, 401);
  assert.equal((await member(path)).status, 403);
  assert.equal((await member(path, 'PUT', { receive: false })).status, 403);
  assert.equal((await f.admin(path, 'PUT', { receive: 'no' })).status, 400);
  assert.equal((await f.admin(path, 'PUT', { receive: false, principal_id: 'someone-else' })).status, 400);
  assert.equal((await f.admin(path, 'POST', { receive: false })).status, 405);

  // Bound to Feishu, but without a private chat with the platform's application there is nowhere to push to.
  assert.equal((await f.admin(path)).value.reachable, false);
  await privateChat(f, 'ou_alice', f.principal, 'oc_alice');
  assert.deepEqual((await f.admin(path)).value, { receive: true, reachable: true, interval_ms: 4 * HOUR });
});
