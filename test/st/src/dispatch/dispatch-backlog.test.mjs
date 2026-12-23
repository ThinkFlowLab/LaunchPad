import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DISPATCH_BACKLOG_AGE_MS,
  DEFAULT_DISPATCH_BACKLOG_PENDING_THRESHOLD,
  DispatchBacklogMonitor,
} from '../../../../dist/dispatch/backlog.js';
import { StorageReport } from '../../../../dist/app/storage.js';
import { safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';
import { channelGet } from '../../../../dist/channels/repo.js';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { auditAll } from '../../../fixtures/identity-copies.mjs';
import { channelFixture, privateChat, until } from '../../../fixtures/channel-fixture.mjs';

async function insertPending(store, count, { repo = '101', type = 'issue.updated', createdAt, prefix = 'ev', nextRunAt = 0 } = {}) {
  await store.pg.sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,summary,facts,options,thread_key,state,next_run_at,created_at)
    SELECT ${prefix} || '-' || n, ${repo}, ${prefix} || '-' || n, ${type}, 'github', 'backlog', '{}', '[]', ${repo} || ':t:' || n, 'pending', ${nextRunAt}, ${createdAt}
    FROM generate_series(1, ${count}::int) n`;
}

test('DispatchBacklogMonitor alerts on >10m age or >500 pending, deduplicates in cooldown, reminds after cooldown, and clears on recovery', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 7));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  await seed(store, "INSERT INTO repositories VALUES('101','org/alpha','10','a'),('102','org/beta','10','a')");

  const baseMs = Date.parse('2026-12-23T10:00:00.000Z');
  let clock = baseMs;
  const events = [];
  const logs = [];
  const monitor = new DispatchBacklogMonitor(store, {
    now: () => clock,
    cooldownMs: 30 * 60_000,
    log: (level, line) => logs.push({ level, line }),
    notifier: payload => { events.push(payload); },
  });
  t.after(() => monitor.stop());

  // 1. Boundary check: exactly 500 pending events aged exactly 10 minutes must NOT alert (thresholds are strictly >).
  await insertPending(store, DEFAULT_DISPATCH_BACKLOG_PENDING_THRESHOLD, {
    repo: '101',
    createdAt: new Date(baseMs - DEFAULT_DISPATCH_BACKLOG_AGE_MS).toISOString(),
    prefix: 'boundary',
  });
  const boundary = await monitor.check();
  assert.equal(boundary.action, 'ok');
  assert.equal(boundary.status.alerting, false);
  assert.equal(boundary.status.snapshot.pending_count, 500);
  assert.equal(events.length, 0);

  // 2. One millisecond past 10 minutes triggers oldest_pending_age alert.
  clock = baseMs + 60_000; // oldest is now 11 min old
  const aged = await monitor.check();
  assert.equal(aged.action, 'alerted');
  assert.equal(aged.status.alerting, true);
  assert.deepEqual(aged.status.reasons, ['oldest_pending_age']);
  assert.equal(aged.status.alert_count, 1);
  assert.equal(aged.status.snapshot.top_repositories[0].repository_name, 'org/alpha');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'alert');
  assert.match(events[0].text, /事件分派队列出现积压/);
  assert.match(events[0].text, /org\/alpha（500 条）/);

  // 3. Inside cooldown window: suppressed (no duplicate alert), while snapshot stays updated.
  clock += 5 * 60_000;
  await insertPending(store, 20, { repo: '102', type: 'subscription.check', createdAt: new Date(clock).toISOString(), prefix: 'extra' });
  const suppressed = await monitor.check();
  assert.equal(suppressed.action, 'suppressed');
  assert.equal(suppressed.status.alerting, true);
  assert.deepEqual(suppressed.status.reasons.sort(), ['oldest_pending_age', 'pending_count']);
  assert.equal(suppressed.status.snapshot.pending_count, 520);
  assert.equal(suppressed.status.snapshot.pending_subscription_check, 20);
  assert.equal(suppressed.status.snapshot.pending_core, 500);
  assert.equal(events.length, 1, 'no duplicate notification inside cooldown');

  // 4. After cooldown elapses: emits reminder #2.
  clock = baseMs + 60_000 + 30 * 60_000;
  const reminded = await monitor.check();
  assert.equal(reminded.action, 'reminded');
  assert.equal(reminded.status.alert_count, 2);
  assert.equal(events.length, 2);
  assert.match(events[1].text, /持续中 #2/);

  // 5. StorageReport exposes dispatch_backlog to super_admin only without extra DB queries.
  const storage = new StorageReport(store, undefined, {}, undefined, undefined, undefined, monitor);
  const superView = await storage.api({ id: 'admin', role: 'super_admin', repositories: [] }, 'GET', '/api/storage');
  assert.equal(superView.runtime.dispatch_backlog.alerting, true);
  assert.equal(superView.runtime.dispatch_backlog.snapshot.pending_count, 520);
  const memberView = await storage.api({ id: 'u2', role: 'project_admin', repositories: ['101'] }, 'GET', '/api/storage');
  assert.equal(memberView.runtime, undefined);

  // 6. Queue drains -> clears alert, records recovered_at, audits recovery, emits recovery notice.
  await store.pg.sql`UPDATE dispatch_events SET state='decided', decided_at=${new Date(clock).toISOString()} WHERE state='pending'`;
  clock += 60_000;
  const recovered = await monitor.check();
  assert.equal(recovered.action, 'recovered');
  assert.equal(recovered.status.alerting, false);
  assert.ok(recovered.status.recovered_at);
  assert.equal(events.length, 3);
  assert.equal(events[2].kind, 'recovered');
  assert.match(events[2].text, /事件分派队列积压已恢复正常/);

  // 7. A brand new pending-count spike (> 500 fresh events) immediately alerts after recovery without waiting for old cooldown.
  clock += 60_000;
  await insertPending(store, 501, { repo: '102', createdAt: new Date(clock).toISOString(), prefix: 'spike' });
  const spike = await monitor.check();
  assert.equal(spike.action, 'alerted');
  assert.deepEqual(spike.status.reasons, ['pending_count']);
  assert.equal(spike.status.alert_count, 1);
  assert.equal(events.length, 4);

  const audits = await auditAll(store, "SELECT action FROM audit WHERE action IN ('dispatch.backlog.alert','dispatch.backlog.recovered') ORDER BY rowid");
  assert.deepEqual(audits.map(r => r.action), [
    'dispatch.backlog.alert',
    'dispatch.backlog.alert',
    'dispatch.backlog.recovered',
    'dispatch.backlog.alert',
  ]);
  assert.ok(logs.some(l => l.level === 'warn' && l.line.includes('[dispatch-backlog] alert')));
  assert.ok(logs.some(l => l.level === 'info' && l.line.includes('[dispatch-backlog] recovered')));
});

test('DispatchBacklogMonitor skips checks during safeShutdown maintenance pause', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 9));
  t.after(() => { safeShutdown.cancel('test'); store.close(); });
  const baseMs = Date.parse('2026-12-23T10:00:00.000Z');
  await insertPending(store, 1, { createdAt: new Date(baseMs - 20 * 60_000).toISOString(), prefix: 'paused' });
  safeShutdown.begin({ waitMs: 5_000, by: 'test' });
  const emitted = [];
  const monitor = new DispatchBacklogMonitor(store, { now: () => baseMs, log: () => {}, notifier: p => emitted.push(p) });
  const res = await monitor.check();
  assert.equal(res.action, 'skipped');
  assert.equal(res.status.alerting, false);
  assert.equal(emitted.length, 0);
});

test('DispatchBacklogMonitor delivers platform_alert via Feishu DM to active super_admin and blocks delivery if demoted/deactivated', async t => {
  const f = await channelFixture(t);
  await privateChat(f, 'ou_alice', f.principal, 'oc_admin_dm');
  const sentTo = id => f.wire.sent.filter(s => s.receive_id === id).map(s => JSON.stringify(s.content));

  const baseMs = Date.parse('2026-12-23T10:00:00.000Z');
  await insertPending(f.h.store, 1, { repo: '101', createdAt: new Date(baseMs - 15 * 60_000).toISOString(), prefix: 'feishu-alert' });

  const monitor = new DispatchBacklogMonitor(f.h.store, {
    now: () => baseMs,
    log: () => {},
    notifier: payload => f.service.notifyPlatformAlert(payload),
  });
  t.after(() => monitor.stop());

  const alerted = await monitor.check();
  assert.equal(alerted.action, 'alerted');
  await until(() => sentTo('oc_admin_dm').length === 1);
  assert.match(sentTo('oc_admin_dm')[0], /事件分派队列出现积压/);
  assert.match(sentTo('oc_admin_dm')[0], /#\/settings\/storage/);

  // Queue recovery notice, then deactivate the super_admin before outbox delivery -> guard must refuse send.
  clearInterval(f.service.timer);
  await f.h.store.pg.sql`UPDATE dispatch_events SET state='decided', decided_at=${new Date(baseMs + 60_000).toISOString()} WHERE state='pending'`;
  const recovered = await monitor.check(baseMs + 60_000);
  assert.equal(recovered.action, 'recovered');
  const outbox = await channelGet(f.h.store, "SELECT * FROM channel_outbox WHERE idempotency_key LIKE 'platform-alert:dispatch_backlog:%:recovered:%'");
  assert.ok(outbox, 'recovery platform_alert should be queued in channel_outbox');

  await seed(f.h.store, 'UPDATE users SET active=0 WHERE id=?', f.principal);
  await f.service.tick();
  const after = await channelGet(f.h.store, 'SELECT state,last_error FROM channel_outbox WHERE id=?', outbox.id);
  assert.equal(after.state, 'failed');
  assert.equal(after.last_error, 'principal_inactive');
  assert.equal(sentTo('oc_admin_dm').length, 1, 'deactivated super_admin must not receive queued platform alert');
});

test('GET /api/storage/dispatch-backlog and /api/auth/me expose lightweight backlog status to super_admin only (#307)', async t => {
  const baseMs = Date.parse('2026-12-23T11:00:00.000Z');
  let clock = baseMs;
  let monitor;
  const h = await harness(t, undefined, store => {
    monitor = new DispatchBacklogMonitor(store, { now: () => clock, log: () => {} });
    return { dispatchBacklog: monitor };
  });
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  const password = testPassword();
  await admin('/api/users', 'POST', { username: 'project-member', password, repository_ids: ['101'] });
  const member = h.client();
  await member('/api/auth/login', 'POST', { username: 'project-member', password });

  // Unauthenticated and non-super-admin access to /api/storage/dispatch-backlog is rejected,
  // and /api/auth/me omits dispatch_backlog for non-super-admin.
  assert.equal((await h.client()('/api/storage/dispatch-backlog')).status, 401);
  assert.equal((await member('/api/storage/dispatch-backlog')).status, 403);
  assert.equal((await admin('/api/storage/dispatch-backlog', 'POST', {})).status, 405);
  const memberMe = await member('/api/auth/me');
  assert.equal(memberMe.status, 200);
  assert.equal('dispatch_backlog' in memberMe.value, false);

  // Initially not alerting.
  const quiet = await admin('/api/storage/dispatch-backlog');
  assert.equal(quiet.status, 200);
  assert.equal(quiet.value.dispatch_backlog.alerting, false);
  const adminMeQuiet = await admin('/api/auth/me');
  assert.equal(adminMeQuiet.value.dispatch_backlog.alerting, false);

  // Trigger backlog alert (> 10m pending age) -> reflected immediately in both lightweight endpoints without running /api/storage scan.
  await insertPending(h.store, 3, { repo: '101', createdAt: new Date(baseMs - 15 * 60_000).toISOString(), prefix: 'light-alert' });
  await monitor.check(baseMs);
  const alerting = await admin('/api/storage/dispatch-backlog');
  assert.equal(alerting.status, 200);
  assert.equal(alerting.value.dispatch_backlog.alerting, true);
  assert.equal(alerting.value.dispatch_backlog.snapshot.pending_count, 3);
  assert.equal(alerting.value.dispatch_backlog.snapshot.top_repositories[0].repository_name, 'fixture/project-101');
  const adminMeAlerting = await admin('/api/auth/me');
  assert.equal(adminMeAlerting.value.dispatch_backlog.alerting, true);
  assert.equal(adminMeAlerting.value.dispatch_backlog.snapshot.pending_count, 3);

  // Recovery clears alerting in both endpoints.
  await h.store.pg.sql`UPDATE dispatch_events SET state='decided', decided_at=${new Date(baseMs + 60_000).toISOString()} WHERE state='pending'`;
  clock = baseMs + 60_000;
  await monitor.check(clock);
  assert.equal((await admin('/api/storage/dispatch-backlog')).value.dispatch_backlog.alerting, false);
  assert.equal((await admin('/api/auth/me')).value.dispatch_backlog.alerting, false);
});
