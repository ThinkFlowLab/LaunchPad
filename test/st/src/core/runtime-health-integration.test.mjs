import test from 'node:test';
import assert from 'node:assert/strict';
import { RuntimeHealthMonitor } from '../../../../dist/core/runtime-health.js';
import { StallMonitor } from '../../../../dist/core/stalls.js';
import { StorageReport } from '../../../../dist/app/storage.js';
import { DispatchBacklogMonitor } from '../../../../dist/dispatch/backlog.js';
import { safeShutdown } from '../../../../dist/maintenance/safe-shutdown.js';
import { clearProgressSettleMetricsForTest, recordProgressSettleAttempt } from '../../../../dist/review/progress.js';
import { channelAll } from '../../../../dist/channels/repo.js';
import { openStore, pgStatements, seed } from '../../../fixtures/store.mjs';
import { harness, setup, account, repository, testPassword } from '../../../fixtures/helpers.mjs';
import { channelFixture, privateChat, until } from '../../../fixtures/channel-fixture.mjs';

async function insertDeliveryAndInbox(store, {
  id,
  queueKey = 'repo:101:ci',
  accountId = 'a',
  endpointId = 'e1',
  repositoryId = '101',
  event = 'workflow_run',
  action = 'completed',
  state = 'pending',
  nextAttemptAt = 0,
  lease = null,
  leaseUntil = 0,
  createdAt,
}) {
  await store.pg.sql`INSERT INTO deliveries(id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers, payload, body_complete, response)
    VALUES (${id}, ${accountId}, ${endpointId}, ${repositoryId}, ${'del-' + id}, ${event}, '/hooks/github', 'accepted', 0, ${new Date(createdAt).toISOString()}, 200, '{}', ${Buffer.from('{}')}, 1, '{}')`;
  await store.pg.sql`INSERT INTO webhook_inbox(delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, attempts, next_attempt_at, lease, lease_until, created_at, updated_at)
    VALUES (${id}, ${queueKey}, ${accountId}, ${endpointId}, ${repositoryId}, ${'del-' + id}, ${event}, ${action}, ${state}, 0, ${nextAttemptAt}, ${lease}, ${leaseUntil}, ${createdAt}, ${createdAt})`;
}

async function seedRepoAndEndpoint(store) {
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  await seed(store, "INSERT INTO endpoints(id,account_id,secret) VALUES('e1','a',?)", store.secrets.seal({ value: 'sec1' }, 'endpoint:e1'));
  await seed(store, "INSERT INTO repositories VALUES('101','org/alpha','10','a'),('102','org/beta','10','a')");
}

test('webhook_inbox health ignores legitimate FIFO backoff heads, alerts on ready-head lag / expired leases / >500 pending, and recovers', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 11));
  t.after(() => store.close());
  await seedRepoAndEndpoint(store);

  const baseMs = Date.parse('2026-12-28T10:00:00.000Z');
  let clock = baseMs;
  const notices = [];
  const monitor = new RuntimeHealthMonitor({
    store,
    now: () => clock,
    config: {
      cooldownMs: 30 * 60_000,
      webhookInboxPendingThreshold: 500,
      webhookInboxAgeMs: 5 * 60_000,
      webhookInboxExpiredLeaseAgeMs: 60_000,
    },
    log: () => {},
    notifier: payload => { notices.push(payload); },
  });
  t.after(() => monitor.stop());

  // 1. Queue head is in legitimate retry backoff (next_attempt_at > now), with a second older pending row behind it:
  // must NOT false-alarm oldest_ready_age because the queue head is intentionally backing off.
  await insertDeliveryAndInbox(store, {
    id: 'wh-backoff-head',
    queueKey: 'repo:101:interactive',
    repositoryId: '101',
    event: 'issues',
    action: 'opened',
    state: 'pending',
    nextAttemptAt: baseMs + 10 * 60_000,
    createdAt: baseMs - 20 * 60_000,
  });
  await insertDeliveryAndInbox(store, {
    id: 'wh-backoff-behind',
    queueKey: 'repo:101:interactive',
    repositoryId: '101',
    event: 'issue_comment',
    action: 'created',
    state: 'pending',
    nextAttemptAt: 0,
    createdAt: baseMs - 15 * 60_000,
  });
  const backoffRes = await monitor.checkWebhookInbox(clock);
  assert.equal(backoffRes.action, 'ok');
  assert.equal(backoffRes.status.alerting, false);
  assert.equal(backoffRes.status.snapshot.backoff_head_count, 1);
  assert.equal(backoffRes.status.snapshot.ready_head_count, 0);
  assert.equal(notices.length, 0);

  // 2. Another lane has a ready head aged > 5 minutes -> alerts with top repo & event.action distribution.
  await insertDeliveryAndInbox(store, {
    id: 'wh-ready-old',
    queueKey: 'repo:102:ci',
    repositoryId: '102',
    event: 'check_run',
    action: 'completed',
    state: 'pending',
    nextAttemptAt: 0,
    createdAt: baseMs - 7 * 60_000,
  });
  await insertDeliveryAndInbox(store, {
    id: 'wh-ready-sharded-ci',
    queueKey: 'repo:101:ci:3',
    repositoryId: '101',
    event: 'workflow_job',
    action: 'completed',
    state: 'pending',
    nextAttemptAt: 0,
    createdAt: baseMs - 2 * 60_000,
  });
  await insertDeliveryAndInbox(store, {
    id: 'wh-ready-default',
    queueKey: 'repo:101:default',
    repositoryId: '101',
    event: 'status',
    action: '',
    state: 'pending',
    nextAttemptAt: 0,
    createdAt: baseMs - 60_000,
  });
  const readyLag = await monitor.checkWebhookInbox(clock);
  assert.equal(readyLag.action, 'alerted');
  assert.deepEqual(readyLag.status.reasons, ['oldest_ready_age']);
  assert.equal(readyLag.status.snapshot.ready_head_count, 3);
  assert.deepEqual(readyLag.status.snapshot.ready_heads_by_lane, {
    interactive: 0,
    default: 1,
    ci: 2,
    legacy: 0,
  });
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /Webhook 收件队列/);
  assert.match(notices[0].text, /org\/alpha|org\/beta/);
  assert.match(notices[0].text, /check_run\.completed/);

  // 3. Drain all pending rows -> recovers cleanly.
  await store.pg.sql`UPDATE webhook_inbox SET state='completed', updated_at=${clock}`;
  clock += 60_000;
  const recovered = await monitor.checkWebhookInbox(clock);
  assert.equal(recovered.action, 'recovered');
  assert.equal(recovered.status.alerting, false);
  assert.equal(notices.length, 2);
  assert.equal(notices[1].kind, 'recovered');

  // 4. Expired processing lease (> 60s past lease_until) triggers expired_lease alert even when pending === 0.
  await insertDeliveryAndInbox(store, {
    id: 'wh-expired-lease',
    queueKey: 'repo:101:default',
    repositoryId: '101',
    event: 'push',
    action: '',
    state: 'processing',
    lease: 'dead-consumer',
    leaseUntil: clock - 2 * 60_000,
    createdAt: clock - 20 * 60_000,
  });
  const expiredLease = await monitor.checkWebhookInbox(clock);
  assert.equal(expiredLease.action, 'alerted');
  assert.deepEqual(expiredLease.status.reasons, ['expired_lease']);
  assert.equal(expiredLease.status.snapshot.expired_lease_count, 1);
  assert.equal(notices.length, 3);
  assert.match(notices[2].text, /租约已过期/);

  // 5. Clear lease and insert 501 fresh pending rows -> triggers pending_count alert.
  await store.pg.sql`UPDATE webhook_inbox SET state='completed', updated_at=${clock}`;
  clock += 60_000;
  await monitor.checkWebhookInbox(clock);
  assert.equal(notices.length, 4); // recovered

  await store.pg.sql`INSERT INTO deliveries(id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers, payload, body_complete, response)
    SELECT 'flood-' || n, 'a', 'e1', '101', 'del-flood-' || n, 'workflow_job', '/hooks/github', 'accepted', 0, ${new Date(clock).toISOString()}, 200, '{}', ${Buffer.from('{}')}, 1, '{}'
    FROM generate_series(1, 501) n`;
  await store.pg.sql`INSERT INTO webhook_inbox(delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, attempts, next_attempt_at, lease, lease_until, created_at, updated_at)
    SELECT 'flood-' || n, 'repo:101:ci', 'a', 'e1', '101', 'del-flood-' || n, 'workflow_job', 'completed', 'pending', 0, 0, NULL, 0, ${clock}, ${clock}
    FROM generate_series(1, 501) n`;
  const flood = await monitor.checkWebhookInbox(clock);
  assert.equal(flood.action, 'alerted');
  assert.deepEqual(flood.status.reasons, ['pending_count']);
  assert.equal(flood.status.snapshot.pending_count, 501);
  assert.equal(flood.status.snapshot.top_events[0].event, 'workflow_job');
  assert.equal(flood.status.snapshot.top_events[0].pending_count, 501);

  // 6. Skips checks cleanly during safeShutdown maintenance pause.
  safeShutdown.begin({ waitMs: 5_000, by: 'test' });
  t.after(() => safeShutdown.cancel('test'));
  assert.equal((await monitor.checkWebhookInbox(clock + 60_000)).action, 'skipped');
});

test('issue_development_progress health reuses dueProgress predicate (including pending=0 unsettled rows) and detects spin loops', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 12));
  t.after(() => { clearProgressSettleMetricsForTest(store); store.close(); });
  await seedRepoAndEndpoint(store);

  const baseMs = Date.parse('2026-12-28T11:00:00.000Z');
  let clock = baseMs;
  const notices = [];
  const monitor = new RuntimeHealthMonitor({
    store,
    now: () => clock,
    config: {
      cooldownMs: 30 * 60_000,
      progressStaleThreshold: 20,
      progressStaleDurationMs: 10 * 60_000,
      progressLoopAttemptsPerMin: 60,
    },
    log: () => {},
    notifier: payload => { notices.push(payload); },
  });
  t.after(() => monitor.stop());

  // Seed 21 due rows: 15 with pending=1 and 6 with pending=0 whose settled_status lags behind tasks.status (including round > 1 with pr_opened).
  for (let i = 1; i <= 21; i++) {
    const taskId = `prog-task-${i}`;
    const isMultiRound = i > 18;
    const isUnsettledOnly = i > 15;
    const input = isMultiRound ? JSON.stringify({ round: 2 }) : JSON.stringify({ round: 1 });
    const status = isMultiRound ? 'pr_opened' : 'completed';
    const result = isMultiRound ? JSON.stringify({ pr_url: `https://github.com/org/alpha/pull/${i}` }) : '{}';
    await store.pg.sql`INSERT INTO tasks(id, repository_id, kind, status, summary, object_number, input, result, created_at, updated_at)
      VALUES (${taskId}, '101', 'task.request', ${status}, 'progress test', ${i}, ${input}::text::jsonb, ${result}::text::jsonb, '2026-12-28T09:00:00.000Z', '2026-12-28T09:00:00.000Z')`;
    await store.pg.sql`INSERT INTO issue_development_progress(task_id, repository_id, number, language, settled_status, pending, final, next_at, created_at, updated_at)
      VALUES (${taskId}, '101', ${i}, 'zh', ${isMultiRound ? 'pr_opened' : 'running'}, ${isUnsettledOnly ? 0 : 1}, 0, 0, '2026-12-28T09:00:00.000Z', '2026-12-28T09:00:00.000Z')`;
  }

  // First detection starts stale timer but must NOT alert before 10m duration elapses.
  const first = await monitor.checkIssueProgress(clock);
  assert.equal(first.action, 'ok');
  assert.equal(first.status.snapshot.due_count, 21);
  assert.equal(first.status.snapshot.pending_due_count, 15);
  assert.equal(first.status.snapshot.unsettled_due_count, 6);
  assert.equal(first.status.snapshot.multi_round_due_count, 3);
  assert.equal(notices.length, 0);

  // At +10 minutes still > 20 -> alerts stale_due_rows.
  clock += 10 * 60_000;
  const stale = await monitor.checkIssueProgress(clock);
  assert.equal(stale.action, 'alerted');
  assert.deepEqual(stale.status.reasons, ['stale_due_rows']);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /issue_development_progress/);
  assert.match(notices[0].text, /多轮 round>1=3/);

  // Finalize all rows -> recovers cleanly.
  await store.pg.sql`UPDATE issue_development_progress SET final = 1, pending = 0`;
  clock += 60_000;
  const recovered = await monitor.checkIssueProgress(clock);
  assert.equal(recovered.action, 'recovered');
  assert.equal(notices.length, 2);

  // High-frequency no-progress spin loop (>= 60 attempts in 60s with 0 progressed) -> triggers spin_loop immediately.
  clock += 60_000;
  for (let i = 0; i < 60; i++) {
    recordProgressSettleAttempt(store, { at: clock - (59 - i) * 500, taskId: 'prog-task-20', repositoryId: '101', progressed: false });
  }
  const spin = await monitor.checkIssueProgress(clock);
  assert.equal(spin.action, 'alerted');
  assert.deepEqual(spin.status.reasons, ['spin_loop']);
  assert.equal(spin.status.thresholds.loop_attempts_per_min, 60);
  assert.equal(spin.status.thresholds.loop_recover_attempts_per_min, 24);
  assert.equal(spin.status.snapshot.no_progress_attempts_last_minute, 60);
  assert.match(notices[2].text, /空转 60 次/);
});

test('issue_development_progress spin_loop alerting applies hysteresis to prevent 1 Hz boundary flapping', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 19));
  t.after(() => { clearProgressSettleMetricsForTest(store); store.close(); });
  await seedRepoAndEndpoint(store);

  const baseMs = Date.parse('2026-12-29T12:00:00.000Z');
  let clock = baseMs;
  const notices = [];
  const monitor = new RuntimeHealthMonitor({
    store,
    now: () => clock,
    config: {
      cooldownMs: 30 * 60_000,
      progressStaleThreshold: 20,
      progressStaleDurationMs: 10 * 60_000,
    },
    log: () => {},
    notifier: payload => { notices.push(payload); },
  });
  t.after(() => monitor.stop());

  const recordBatch = (atEnd, noProgressCount, progressedCount = 0) => {
    const total = noProgressCount + progressedCount;
    for (let i = 0; i < total; i++) {
      recordProgressSettleAttempt(store, {
        at: atEnd - (total - 1 - i) * 500,
        taskId: 'spin-task-1',
        repositoryId: '101',
        progressed: i >= noProgressCount,
      });
    }
  };

  // 1) Below default trigger threshold (49 < 50) -> stays ok.
  recordBatch(clock, 49, 0);
  const below = await monitor.checkIssueProgress(clock);
  assert.equal(below.action, 'ok');
  assert.deepEqual(below.status.reasons, []);
  assert.equal(below.status.thresholds.loop_attempts_per_min, 50);
  assert.equal(below.status.thresholds.loop_recover_attempts_per_min, 20);

  // 2) Reaches trigger threshold (>= 50 with < 5% progressed) -> alerts spin_loop.
  clock += 65_000;
  recordBatch(clock, 50, 0);
  const alerted = await monitor.checkIssueProgress(clock);
  assert.equal(alerted.action, 'alerted');
  assert.deepEqual(alerted.status.reasons, ['spin_loop']);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /触发 >= 50 次\/分，恢复 < 20 次\/分/);

  // 3) Jitter below 50 (49/min, then 20/min with 4 progressed -> 16.7% < 20%) stays active without flapping to recovered.
  clock += 65_000;
  recordBatch(clock, 49, 0);
  const jitter = await monitor.checkIssueProgress(clock);
  assert.equal(jitter.action, 'suppressed');
  assert.deepEqual(jitter.status.reasons, ['spin_loop']);
  assert.equal(notices.length, 1);

  clock += 65_000;
  recordBatch(clock, 20, 4);
  const floorEdge = await monitor.checkIssueProgress(clock);
  assert.equal(floorEdge.action, 'suppressed');
  assert.deepEqual(floorEdge.status.reasons, ['spin_loop']);
  assert.equal(notices.length, 1);

  // 4) Dropping below recovery threshold (19 < 20) recovers cleanly.
  clock += 65_000;
  recordBatch(clock, 19, 0);
  const recLow = await monitor.checkIssueProgress(clock);
  assert.equal(recLow.action, 'recovered');
  assert.deepEqual(recLow.status.reasons, []);
  assert.equal(notices.length, 2);

  // 5) Re-trigger at 50, then recover when progressed ratio reaches >= 20% (7 / 32 = 21.9%).
  clock += 65_000;
  recordBatch(clock, 50, 0);
  assert.equal((await monitor.checkIssueProgress(clock)).action, 'alerted');
  assert.equal(notices.length, 3);

  clock += 65_000;
  recordBatch(clock, 25, 7);
  const recProgressed = await monitor.checkIssueProgress(clock);
  assert.equal(recProgressed.action, 'recovered');
  assert.deepEqual(recProgressed.status.reasons, []);
  assert.equal(notices.length, 4);

  // 6) Active stale_due_rows alone must NOT lower the spin_loop entry threshold from 50 to 20.
  for (let i = 1; i <= 21; i++) {
    const taskId = `stale-only-${i}`;
    await store.pg.sql`INSERT INTO tasks(id, repository_id, kind, status, summary, object_number, input, result, created_at, updated_at)
      VALUES (${taskId}, '101', 'task.request', 'completed', 'stale test', ${i}, '{"round":1}'::jsonb, '{}'::jsonb, '2026-12-29T09:00:00.000Z', '2026-12-29T09:00:00.000Z')`;
    await store.pg.sql`INSERT INTO issue_development_progress(task_id, repository_id, number, language, settled_status, pending, final, next_at, created_at, updated_at)
      VALUES (${taskId}, '101', ${i}, 'zh', 'running', 1, 0, 0, '2026-12-29T09:00:00.000Z', '2026-12-29T09:00:00.000Z')`;
  }
  clock += 65_000;
  await monitor.checkIssueProgress(clock);
  clock += 10 * 60_000;
  recordBatch(clock, 30, 0);
  const staleOnly = await monitor.checkIssueProgress(clock);
  assert.equal(staleOnly.action, 'alerted');
  assert.deepEqual(staleOnly.status.reasons, ['stale_due_rows']);
});

test('GET /api/storage exposes full runtime health to platform super_admin only with zero extra DB queries, and delivers Feishu alert/reminder/recovery', async t => {
  const f = await channelFixture(t);
  await privateChat(f, 'ou_alice', f.principal, 'oc_super_dm');
  const sentTo = id => f.wire.sent.filter(s => s.receive_id === id).map(s => JSON.stringify(s.content));

  const baseMs = Date.parse('2026-12-28T14:00:00.000Z');
  let clock = baseMs;
  const dispatchBacklog = new DispatchBacklogMonitor(f.h.store, {
    now: () => clock,
    log: () => {},
    notifier: payload => f.service.notifyPlatformAlert(payload),
  });
  let heapMib = 850;
  const runtimeHealth = new RuntimeHealthMonitor({
    store: f.h.store,
    dispatchBacklog,
    now: () => clock,
    config: { cooldownMs: 30 * 60_000, heapRatioThreshold: 0.75, heapConsecutiveSamples: 3 },
    log: () => {},
    notifier: payload => f.service.notifyPlatformAlert(payload),
    readMemory: () => ({
      rss: 950 * 1024 * 1024,
      heapUsed: heapMib * 1024 * 1024,
      heapTotal: 900 * 1024 * 1024,
      external: 16 * 1024 * 1024,
      arrayBuffers: 8 * 1024 * 1024,
      heapSizeLimit: 1024 * 1024 * 1024,
      usedHeapSize: heapMib * 1024 * 1024,
      totalHeapSize: 900 * 1024 * 1024,
      mallocedMemory: 12 * 1024 * 1024,
      peakMallocedMemory: 12 * 1024 * 1024,
      heapSpaces: [{ name: 'old_space', size_bytes: 900 * 1024 * 1024, used_bytes: heapMib * 1024 * 1024, available_bytes: 0, physical_bytes: 900 * 1024 * 1024 }],
    }),
    readProc: async () => ({ available: true, rss_anon_bytes: 820 * 1024 * 1024, vm_hwm_bytes: 960 * 1024 * 1024, threads: 10, open_fds: 42, cgroup_memory_limit_bytes: null }),
  });
  t.after(async () => { await runtimeHealth.stop(); await dispatchBacklog.stop(); });

  // Trigger alert (3 consecutive samples), then a reminder once the push interval has passed, then recovery -> all 3 MUST be delivered (outbox must not swallow reminder).
  await runtimeHealth.sampleMemory(clock);
  clock += 60_000;
  await runtimeHealth.sampleMemory(clock);
  clock += 60_000;
  assert.equal((await runtimeHealth.sampleMemory(clock)).highWaterAction, 'alerted');
  await until(() => sentTo('oc_super_dm').length === 1);
  assert.match(sentTo('oc_super_dm')[0], /进程内存达到高水位/);

  clock += 4 * 3_600_000;
  assert.equal((await runtimeHealth.sampleMemory(clock)).highWaterAction, 'reminded');
  await until(() => sentTo('oc_super_dm').length === 2);
  assert.match(sentTo('oc_super_dm')[1], /已持续约 240\.0 分钟/);

  heapMib = 300;
  clock += 60_000;
  assert.equal((await runtimeHealth.sampleMemory(clock)).highWaterAction, 'recovered');
  await until(() => sentTo('oc_super_dm').length === 3);
  assert.match(sentTo('oc_super_dm')[2], /进程内存水位已恢复正常/);

  const outboxRows = await channelAll(f.h.store, "SELECT idempotency_key, state FROM channel_outbox WHERE idempotency_key LIKE 'platform-alert:runtime_memory_high_water:%' ORDER BY created_at");
  assert.equal(outboxRows.length, 3, 'alert #1, reminder #2, and recovery each have distinct outbox idempotency keys');

  // Verify StorageReport exposes memory/queues/gauges/alerts with ZERO extra PG queries beyond trajectory_usage,
  // using an isolated store with no background channel/webhook pollers to ensure deterministic query counting.
  const isolatedStore = await openStore(':memory:', Buffer.alloc(32, 13));
  t.after(() => isolatedStore.close());
  const storage = new StorageReport(isolatedStore, undefined, {}, undefined, undefined, undefined, dispatchBacklog, runtimeHealth);
  await storage.refresh();
  const { result: superView, seen } = await pgStatements(isolatedStore, () =>
    storage.api({ id: 'admin', role: 'super_admin', repositories: [] }, 'GET', '/api/storage'));
  assert.equal(seen.length, 1);
  assert.match(seen[0], /FROM trajectory_usage\b/);
  assert.ok(superView.runtime.memory.current.heap_used_bytes > 0);
  assert.ok(superView.runtime.queues.webhook_inbox);
  assert.ok(superView.runtime.queues.dispatch_events);
  assert.ok(superView.runtime.queues.issue_development_progress);
  assert.ok(Array.isArray(superView.runtime.gauges.items));
  assert.equal(superView.runtime.alerts.active_count, 0);
  assert.ok(superView.runtime.alerts.recent_recovered_at);

  // Verify HTTP endpoint enforces strict super_admin permission boundary (non-super-admin receives no runtime diagnostics).
  const h = await harness(t);
  const { admin } = await setup(h);
  const acc = await account(admin);
  await repository(admin, acc.id, '101');
  const pw = testPassword();
  await admin('/api/users', 'POST', { username: 'project-admin-user', password: pw, repository_ids: ['101'] });
  const member = h.client();
  await member('/api/auth/login', 'POST', { username: 'project-admin-user', password: pw });

  const adminRes = await admin('/api/storage');
  assert.equal(adminRes.status, 200);
  assert.ok(adminRes.value.runtime.memory.current);
  assert.ok(adminRes.value.runtime.queues.webhook_inbox);
  assert.ok(adminRes.value.runtime.queues.issue_development_progress);
  assert.ok(adminRes.value.runtime.gauges.items.length >= 10);
  assert.ok(adminRes.value.runtime.alerts);

  const memberRes = await member('/api/storage');
  assert.equal(memberRes.status, 200);
  assert.equal(memberRes.value.runtime, undefined, 'non-super-admin must never receive runtime health diagnostics');
});

test('GET /api/management/conversations/:id/events?stream=1 long-poll does not emit [slow] alerts (#550)', async t => {
  const slowLogs = [];
  const stalls = new StallMonitor({ slowMs: 40, log: line => { slowLogs.push(line); } });
  const h = await harness(t, undefined, { stalls });
  const { admin } = await setup(h);

  const created = await admin('/api/management/conversations', 'POST', { scope: 'platform' });
  assert.equal(created.status, 201);
  const convId = created.value.conversation.id;
  const principalId = created.value.conversation.principal_id;
  const [principalRow] = await h.store.pg.sql`SELECT authorization_revision FROM principals WHERE id=${principalId}`;
  const authRev = Number(principalRow?.authorization_revision ?? 0);

  // Seed an active turn so stream() holds the NDJSON long-poll open across multiple 200ms poll ticks (> slowMs=40ms).
  const nowIso = new Date().toISOString();
  await h.store.pg.sql`INSERT INTO management_messages(id, conversation_id, source_message, input, state, authorization_revision, created_at, updated_at)
    VALUES ('msg-stream-550', ${convId}, 'src-1', '{}', 'running', ${authRev}, ${nowIso}, ${nowIso})`;

  // Clear any slow-request baseline from password hashing during setup() before measuring the stream request itself.
  slowLogs.length = 0;
  const slowCountBefore = stalls.summary().totals.slow_request_count;

  const startedAt = Date.now();
  const streamPromise = fetch(`${h.admin}/api/management/conversations/${convId}/events?stream=1&after=0`, {
    headers: { Cookie: admin.cookie(), Connection: 'close' },
  }).then(async res => ({
    status: res.status,
    contentType: res.headers.get('content-type') ?? '',
    body: await res.text(),
  }));

  // Hold the active turn open past slowMs (40ms), then complete it so stream() ends cleanly on the next 200ms poll.
  await new Promise(resolve => setTimeout(resolve, 120));
  await h.store.pg.sql`UPDATE management_messages SET state='completed', updated_at=${new Date().toISOString()} WHERE id='msg-stream-550'`;

  const streamRes = await streamPromise;
  const elapsedMs = Date.now() - startedAt;
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.contentType, /application\/x-ndjson/);
  assert.ok(elapsedMs >= 100, `expected long-poll to stay open past slowMs=40ms, got ${elapsedMs}ms`);
  assert.equal(slowLogs.length, 0, `expected zero [slow] logs for management stream long-poll, got: ${slowLogs.join('; ')}`);
  assert.equal(stalls.summary().totals.slow_request_count, slowCountBefore);

  // Non-streaming history endpoint still works normally.
  const historyRes = await admin(`/api/management/conversations/${convId}/events?after=0`);
  assert.equal(historyRes.status, 200);
  assert.equal(historyRes.value.conversation_id, convId);
});
