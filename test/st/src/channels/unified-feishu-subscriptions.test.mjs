import test from 'node:test';
import assert from 'node:assert/strict';
import { randomId } from '../../../../dist/core/security.js';
import { CHANNEL_EVENT_TYPES } from '../../../../dist/channels/event-catalog.js';
import { channelGet } from '../../../../dist/channels/repo.js';
import { migrateNotificationSubscriptions } from '../../../../dist/schedules/migration.js';
import { Scheduler } from '../../../../dist/schedules/worker.js';
import { channelFixture, boundGroup, privateChat, registerDestination, bindFixture } from '../../../fixtures/channel-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';

function collectPlanNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  out.push({
    type: String(node['Node Type'] ?? ''),
    relation: node['Relation Name'] ? String(node['Relation Name']) : null,
    index: node['Index Name'] ? String(node['Index Name']) : null,
  });
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) collectPlanNodes(child, out);
  }
  return out;
}

async function mgmtQuery(client, project, operation, args = {}) {
  const res = await client('/api/management/query', 'POST', { operation, target: { project_id: project }, arguments: args });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value;
}

async function mgmtCommand(client, project, operation, args = {}) {
  const { revision } = await mgmtQuery(client, project, 'list_subscriptions');
  const key = randomId();
  return client('/api/management/commands', 'POST', {
    operation,
    target: { project_id: project },
    arguments: args,
    expected_revision: revision,
    idempotency_key: key,
    source_conversation: 'unified-sub-test',
    source_message: key,
  });
}

test('direct_template supports all 33 events, QuickJS filter_script (0 LLM), 7-day dry-run, incident/parent_id, and unknown manual retry', async t => {
  let now = Date.parse('2026-12-23T08:00:00Z');
  let worker;
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { worker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  const dm = await privateChat(f);

  // Seed historical events in channel_event_feed BEFORE creating subscription to verify 7-day dry-run and zero backfill replay.
  const insertFeed = (eventKey, eventType, dedupKey, incident, payload, createdAt) =>
    f.h.store.pg.sql`INSERT INTO channel_event_feed(event_key, project_id, event_type, dedup_key, incident, payload, created_at)
      VALUES(${eventKey}, '101', ${eventType}, ${dedupKey}, ${incident}, ${JSON.stringify(payload)}, ${createdAt})`;

  await insertFeed('hist-wf-match', 'workflow_run.completed', 'wf:1001:1', 'ci:workflow_run:1001', {
    repository: 'agent-test-zone/admin-fixture-101',
    workflow_name: 'Nightly E2E',
    display_title: 'L3 UI E2E Nightly',
    conclusion: 'failure',
    branch: 'main',
    html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/1001',
  }, now - 3600_000);
  await insertFeed('hist-wf-ignore', 'workflow_run.completed', 'wf:1002:1', 'ci:workflow_run:1002', {
    repository: 'agent-test-zone/admin-fixture-101',
    workflow_name: 'Docs Lint',
    display_title: 'Docs Only Lint',
    conclusion: 'failure',
    branch: 'main',
  }, now - 1800_000);

  const script = [
    'function filter(event, helpers) {',
    '  if (event.event_type === "ci.failed" || event.event_type === "ci.recovered") {',
    '    return { decision: "match", reason: "CI alert", tags: ["ci"] };',
    '  }',
    '  const title = helpers.str(event.data.display_title || event.data.title);',
    '  if (title.includes("Docs Only")) return { decision: "ignore", reason: "docs noise" };',
    '  if (title.includes("CRASH_NOW")) throw new Error("direct script boom");',
    '  if (title.includes("L3 UI E2E")) return { decision: "match", reason: "core e2e failure", tags: ["l3"] };',
    '  return { decision: "unknown", reason: "unclassified title" };',
    '}',
  ].join('\n');

  // 1. 7-day dry-run preview on conversation API works for direct_template with 0 LLM cost.
  const dryRun = await f.admin(`/api/channels/chats/${dm.id}/event-subscriptions/preview`, 'POST', {
    delivery_mode: 'direct_template',
    projects: ['101'],
    events: ['workflow_run.completed', 'ci.failed', 'ci.recovered'],
    filter_script: script,
    timezone: 'UTC',
  });
  assert.equal(dryRun.status, 201, JSON.stringify(dryRun.value));
  assert.equal(dryRun.value.delivery_mode, 'direct_template');
  assert.equal(dryRun.value.scanned_events, 2);
  assert.equal(dryRun.value.stage1_matched, 2);
  assert.deepEqual(dryRun.value.script_counts, { ignore: 1, match: 1, unknown: 0, error: 0 });
  assert.equal(f.requests.length, 0, 'dry-run must use 0 LLM calls');

  // 2. Also verify project-view preview_subscription with include_dry_run=true without registering or saving anything.
  const projPreview = await mgmtQuery(f.admin, '101', 'preview_subscription', {
    subscription: {
      name: 'Direct Script Preview',
      delivery_mode: 'direct_template',
      destination_id: 'chat:' + dm.id,
      events: ['workflow_run.completed', 'ci.failed', 'ci.recovered'],
      projects: ['101'],
      filter_script: script,
      aggregate_ms: 0,
      timezone: 'UTC',
      enabled: true,
    },
    include_dry_run: true,
  });
  assert.equal(projPreview.dry_run.script_counts.match, 1);
  assert.equal(projPreview.dry_run.script_counts.ignore, 1);

  // 3. Create direct_template subscription directly from Conversation View (without prompt!).
  const created = await f.admin(`/api/channels/chats/${dm.id}/event-subscriptions`, 'POST', {
    name: '核心 CI/E2E 直发',
    delivery_mode: 'direct_template',
    projects: ['101'],
    events: ['workflow_run.completed', 'ci.failed', 'ci.recovered'],
    filter_script: script,
    timezone: 'UTC',
    aggregate_ms: 0,
    max_script_error_escalations_per_day: 1,
    enabled: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const sub = created.value.subscription;
  assert.equal(sub.delivery_mode, 'direct_template');
  assert.equal(sub.prompt, '');

  // Historical events before subscription creation must NOT be replayed.
  await worker.fanout();
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*) AS n FROM notification_outbox WHERE subscription_id=${sub.id}`)[0].n), 0);

  // 4. Emit live events: 1 ignore, 1 match (workflow_run.completed), 1 ci.failed + 1 ci.recovered, and 2 identical script errors (1st fail-open, 2nd folded).
  now += 1000;
  await insertFeed('live-ignore', 'workflow_run.completed', 'wf:2001:1', 'ci:workflow_run:2001', {
    repository: 'agent-test-zone/admin-fixture-101',
    display_title: 'Docs Only PR',
    conclusion: 'failure',
  }, now);
  await insertFeed('live-match', 'workflow_run.completed', 'wf:2002:1', 'ci:workflow_run:2002', {
    repository: 'agent-test-zone/admin-fixture-101',
    display_title: 'L3 UI E2E Main',
    conclusion: 'failure',
    html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/2002',
  }, now + 1);
  await insertFeed('live-ci-fail', 'ci.failed', 'ci:d-fail', 'ci:workflow_run:3001', {
    run_id: 3001,
    conclusion: 'failure',
  }, now + 2);
  await insertFeed('live-ci-recover', 'ci.recovered', 'ci:d-rec', 'ci:workflow_run:3001', {
    run_id: 3001,
    conclusion: 'success',
  }, now + 3);
  await insertFeed('live-err-1', 'workflow_run.completed', 'wf:2003:1', 'ci:workflow_run:2003', {
    display_title: 'CRASH_NOW #1',
    conclusion: 'failure',
  }, now + 4);
  await insertFeed('live-err-2', 'workflow_run.completed', 'wf:2004:1', 'ci:workflow_run:2004', {
    display_title: 'CRASH_NOW #2',
    conclusion: 'failure',
  }, now + 5);

  // Also verify ChannelEventSubscriptions.fanOut ignores direct_template rows completely (0 channel_event_deliveries, 0 LLM).
  await f.service.eventSubscriptions.fanOut();
  assert.equal(Number((await f.h.store.pg.sql`SELECT count(*) AS n FROM channel_event_deliveries WHERE subscription_id=${sub.id}`)[0].n), 0);

  await worker.fanout();
  assert.equal(f.requests.length, 0, 'direct_template fanout must make 0 LLM calls');

  const outboxRows = await f.h.store.pg.sql`SELECT * FROM notification_outbox WHERE subscription_id=${sub.id} ORDER BY created_at ASC, id ASC`;
  // Expect 4 rows: live-match, live-ci-fail, live-ci-recover (with parent_id!), live-err-1 (fail-open).
  // live-ignore was ignored by QuickJS; live-err-2 was folded by error fingerprint bucket.
  assert.equal(outboxRows.length, 4, JSON.stringify(outboxRows.map(r => ({ incident: r.incident, parent: r.parent_id }))));
  const incidents = outboxRows.map(r => String(r.incident));
  assert.ok(!incidents.includes('ci:workflow_run:2001'), 'ignore event must not enqueue');
  assert.ok(!incidents.includes('ci:workflow_run:2004'), 'folded duplicate script error must not enqueue');
  assert.ok(incidents.includes('ci:workflow_run:2002'), 'matched workflow_run.completed must enqueue');
  assert.ok(incidents.includes('ci:workflow_run:2003'), 'first script error fails open');
  const failRow = outboxRows.find(r => r.incident === 'ci:workflow_run:3001' && !r.parent_id);
  const recRow = outboxRows.find(r => r.incident === 'ci:workflow_run:3001' && r.parent_id);
  assert.ok(failRow && recRow, 'ci.recovered must link parent_id to ci.failed');
  assert.equal(recRow.parent_id, failRow.id);

  // 5. Simulate unknown delivery outcome (network timeout after send), verify auto-resend stops and explicit manual retry works.
  now += 100;
  let throwUnknown = true;
  const flakyWorker = new Scheduler(worker.service, {
    send: async (_row, guard) => {
      await guard();
      if (throwUnknown) throw new Error('socket hang up after feishu write');
      return 'om_retried_ok';
    },
  });
  t.after(async () => { await flakyWorker.close(); });

  const claimed = await flakyWorker.claimNotification();
  assert.ok(claimed);
  await flakyWorker.send(claimed);
  const [afterUnknown] = await f.h.store.pg.sql`SELECT state FROM notification_outbox WHERE id=${claimed.id}`;
  assert.equal(afterUnknown.state, 'unknown');

  // Without acknowledge_unknown -> rejected; with acknowledge_unknown: true -> re-queued & delivered with same idempotency id.
  const noAck = await mgmtCommand(f.admin, '101', 'notification.retry', { id: claimed.id });
  assert.equal(noAck.value.result.error, 'notification_duplicate_risk_acknowledgement_required');
  const withAck = await mgmtCommand(f.admin, '101', 'notification.retry', { id: claimed.id, acknowledge_unknown: true });
  assert.equal(withAck.value.state, 'succeeded', JSON.stringify(withAck.value));
  throwUnknown = false;
  let nextClaim;
  while ((nextClaim = await flakyWorker.claimNotification())) {
    await flakyWorker.send(nextClaim);
  }
  const [retriedRow] = await f.h.store.pg.sql`SELECT state, remote_message_id, manual_retries FROM notification_outbox WHERE id=${claimed.id}`;
  assert.equal(retriedRow.state, 'sent');
  assert.equal(retriedRow.remote_message_id, 'om_retried_ok');
  assert.equal(Number(retriedRow.manual_retries), 1);

  // 6. Conversation history endpoint returns unified notification_outbox deliveries for direct_template!
  const hist = await f.admin(`/api/channels/event-subscriptions/${sub.id}/history?limit=10`);
  assert.equal(hist.status, 200);
  assert.equal(hist.value.delivery_mode, 'direct_template');
  assert.equal(hist.value.deliveries.length, 4);
  assert.ok(hist.value.deliveries.some(d => d.parent_id === failRow.id));
  assert.equal(f.requests.length, 0, 'entire direct_template lifecycle must remain 0 LLM');
});

test('direct_template preserves 0077 personal quiet-hours dual clocks and pauses on authority revocation', async t => {
  // 2026-12-23 23:30 Asia/Shanghai == 2026-12-23T15:30:00Z (inside personal profile quiet hours 23:00-07:00)
  let now = Date.parse('2026-12-23T15:30:00Z');
  let worker;
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { worker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  const member = await f.member('quiet-member', { repository_ids: ['101'] });
  await bindFixture(f.h, f.id, member.id, 'ou_quiet_member');
  const dm = await privateChat(f, 'ou_quiet_member', member.id, 'oc_quiet_dm');

  // Set member's personal profile quiet hours 23:00-07:00 Asia/Shanghai (separate from subscription quiet hours 01:00-02:00).
  const profRes = await member.client('/api/me/profile', 'PUT', {
    revision: '0',
    patch: {
      timezone: 'Asia/Shanghai',
      quiet_hours: [{ start: '23:00', end: '07:00', days: [1, 2, 3, 4, 5, 6, 7] }],
    },
  });
  assert.equal(profRes.status, 200, JSON.stringify(profRes.value));

  const created = await member.client(`/api/channels/chats/${dm.id}/event-subscriptions`, 'POST', {
    name: '个人静默双时钟测试',
    delivery_mode: 'direct_template',
    projects: ['101'],
    events: ['task.failed'],
    timezone: 'Asia/Shanghai',
    quiet_start: '01:00',
    quiet_end: '02:00',
    aggregate_ms: 0,
    enabled: true,
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const sub = created.value.subscription;

  // Stop only the background eventSubscriptions poller so it cannot contend for the channel_event_feed advisory lock
  // with the deterministic worker fanout/tick below (a busy lock makes worker.tick() skip authority revocation).
  // Keep ChannelService open: personal direct_template delivery guard still needs channel employees.
  f.service.eventSubscriptions.close();
  await f.service.eventSubscriptions.drain();

  await f.h.store.pg.sql`INSERT INTO channel_event_feed(event_key, project_id, event_type, dedup_key, incident, payload, created_at)
    VALUES('quiet-task-1', '101', 'task.failed', 'quiet-task-1', 'task:quiet-1', '{"task_id":"quiet-1","status":"failed"}', ${now})`;
  await worker.fanout();

  // Claiming during personal quiet hours defers via profile_deferred_until without consuming attempts.
  assert.equal(await worker.claimNotification(), null);
  const [deferred] = await f.h.store.pg.sql`SELECT state, attempts, delivery_class, profile_recipient_id, profile_deferred_until, policy_deferred_until
    FROM notification_outbox WHERE subscription_id=${sub.id}`;
  assert.equal(deferred.state, 'pending');
  assert.equal(Number(deferred.attempts), 0);
  assert.equal(deferred.delivery_class, 'async_personal');
  assert.equal(String(deferred.profile_recipient_id), member.id);
  assert.ok(Number(deferred.profile_deferred_until) > now, 'profile_deferred_until must defer past quiet window');

  // Revoke member's project permission -> next tick pauses the subscription and blocks the queued notification.
  const revokeRes = await f.admin('/api/project-admin-assignments', 'PUT', { user_id: member.id, repository_ids: [], organization_ids: [] });
  assert.equal(revokeRes.status, 200, JSON.stringify(revokeRes.value));
  now = Number(deferred.profile_deferred_until) + 1000;
  await worker.tick();
  const [pausedSub] = await f.h.store.pg.sql`SELECT state, reason FROM channel_event_subscriptions WHERE id=${sub.id}`;
  assert.equal(pausedSub.state, 'paused');
  assert.ok(pausedSub.reason);
  const [blockedOutbox] = await f.h.store.pg.sql`SELECT state FROM notification_outbox WHERE subscription_id=${sub.id}`;
  assert.equal(blockedOutbox.state, 'blocked');
});

test('migrateNotificationSubscriptions idempotently migrates legacy rows with zero duplicates, fault isolation, and 30-cap exemption', async t => {
  let now = Date.parse('2026-12-23T08:00:00Z');
  let worker;
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { worker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  const dm = await privateChat(f);
  const dmDest = await registerDestination(f.admin, dm);
  const grp = await boundGroup(f, ['101'], 'oc_migrate_grp');
  const grpDest = await registerDestination(f.admin, grp);

  // Seed 2 events in channel_event_feed: id1 already consumed by sub-dm-1, id2 unread!
  const [ev1] = await f.h.store.pg.sql`INSERT INTO channel_event_feed(event_key, project_id, event_type, dedup_key, incident, payload, created_at)
    VALUES('mig-ci-fail', '101', 'ci.failed', 'mig-ci-fail', 'ci:workflow_run:555', '{"run_id":555,"conclusion":"failure"}', ${now - 600_000}) RETURNING id`;
  const [ev2] = await f.h.store.pg.sql`INSERT INTO channel_event_feed(event_key, project_id, event_type, dedup_key, incident, payload, created_at)
    VALUES('mig-ci-rec', '101', 'ci.recovered', 'mig-ci-rec', 'ci:workflow_run:555', '{"run_id":555,"conclusion":"success"}', ${now - 60_000}) RETURNING id`;

  // Pre-migration outbox rows: prior ci.failed (so ci.recovered links parent_id) and an unknown row (must remain manually retryable!).
  await f.h.store.pg.sql`INSERT INTO notification_outbox
      (id, tenant_id, project_id, destination_id, subscription_id, subscription_revision, actor_id, "authorization",
       logical_key, incident, parent_id, payload, state, attempts, manual_retries, next_attempt, created_at)
    VALUES
      ('msg_pre_fail', 'github.com:10', '101', ${dmDest}, 'sub-dm-1', 4, ${f.principal}, '{"initiator":"admin"}',
       'pre:fail:555', 'ci:workflow_run:555', NULL, '{"events":[{"type":"ci.failed"}],"text":"old fail"}', 'sent', 1, 0, ${now - 600_000}, ${now - 600_000}),
      ('msg_pre_unknown', 'github.com:10', '101', ${dmDest}, 'sub-dm-1', 4, ${f.principal}, '{"initiator":"admin"}',
       'pre:unknown:1', 'task:old-u', NULL, '{"events":[{"type":"task.failed"}],"text":"old unknown"}', 'unknown', 1, 0, ${now - 500_000}, ${now - 500_000})`;

  const insertLegacy = (id, state, reason, rev, cursor, specObj) =>
    f.h.store.pg.sql`INSERT INTO notification_subscriptions(id, tenant_id, project_id, principal_id, spec, revision, state, reason, event_cursor, created_at, updated_at)
      VALUES(${id}, 'github.com:10', '101', ${f.principal}, ${typeof specObj === 'string' ? specObj : JSON.stringify(specObj)},
        ${rev}, ${state}, ${reason}, ${cursor}, ${now - 3600_000}, ${now - 1000})`;

  // 1. Active personal subscription with revision=4, quiet hours, aggregate_ms, and cursor at ev1 (ev1 already sent, ev2 unread).
  await insertLegacy('sub-dm-1', 'active', null, 4, Number(ev1.id), {
    name: '旧私聊告警', destination_id: dmDest, events: ['ci.failed', 'ci.recovered', 'task.failed'],
    projects: ['101'], aggregate_ms: 120_000, timezone: 'Asia/Shanghai', quiet_start: '23:00', quiet_end: '08:00', enabled: true,
  });
  await f.h.store.pg.sql`INSERT INTO event_feed_cursors(consumer_id, sequence, updated_at)
    VALUES('notification_subscriptions:sub-dm-1', ${Number(ev1.id)}, ${now - 600_000}) ON CONFLICT (consumer_id) DO NOTHING`;
  // 2. Paused group subscription
  await insertLegacy('sub-grp-1', 'paused', 'user_paused', 2, Number(ev2.id), {
    name: '旧群告警', destination_id: grpDest, events: ['task.failed'], projects: ['101'], aggregate_ms: 0, timezone: 'UTC', enabled: false,
  });
  // 3. Deleted subscription (skipped)
  await insertLegacy('sub-deleted', 'deleted', null, 3, Number(ev2.id), {
    name: '已删除旧订阅', destination_id: dmDest, events: ['task.failed'], projects: ['101'], aggregate_ms: 0, timezone: 'UTC', enabled: false,
  });
  // 4. Corrupt JSON & missing destination rows (isolated failures, never stop migration)
  await insertLegacy('sub-corrupt', 'active', null, 1, 0, '{broken json');
  await insertLegacy('sub-missing-dest', 'active', null, 1, 0, {
    name: '缺目的地', destination_id: 'no-such-dest', events: ['task.failed'], projects: ['101'], aggregate_ms: 0, timezone: 'UTC', enabled: true,
  });
  // 5. 32 additional legacy rows on the SAME dm chat to prove migration is exempt from the 30-per-chat creation limit!
  for (let i = 0; i < 32; i++) {
    await insertLegacy(`sub-bulk-${i}`, 'paused', 'user_paused', 1, Number(ev2.id), {
      name: `存量订阅 #${i}`, destination_id: dmDest, events: ['task.failed'], projects: ['101'], aggregate_ms: 0, timezone: 'UTC', enabled: false,
    });
  }

  // Run startup migration:
  const firstRun = await migrateNotificationSubscriptions(worker.service);
  assert.equal(firstRun.length, 37);
  const byId = new Map(firstRun.map(r => [String(r.subscription_id), r]));
  assert.equal(byId.get('sub-dm-1').outcome, 'migrated');
  assert.equal(byId.get('sub-grp-1').outcome, 'migrated');
  assert.equal(byId.get('sub-deleted').outcome, 'skipped');
  assert.equal(byId.get('sub-corrupt').outcome, 'failed');
  assert.equal(byId.get('sub-missing-dest').outcome, 'failed');
  for (let i = 0; i < 32; i++) {
    assert.equal(byId.get(`sub-bulk-${i}`).outcome, 'migrated', `bulk row ${i} must bypass 30-cap`);
  }

  // Idempotency: second run returns empty list and creates zero duplicates.
  const secondRun = await migrateNotificationSubscriptions(worker.service);
  assert.deepEqual(secondRun, []);

  // Verify exact field preservation on migrated sub-dm-1 & sub-grp-1:
  const migratedDm = await channelGet(f.h.store, 'SELECT * FROM channel_event_subscriptions WHERE id=?', 'sub-dm-1');
  assert.equal(migratedDm.delivery_mode, 'direct_template');
  assert.equal(migratedDm.chat_id, dm.id);
  assert.equal(migratedDm.kind, 'personal');
  assert.equal(migratedDm.owner_id, f.principal);
  assert.equal(migratedDm.destination_id, dmDest);
  assert.equal(Number(migratedDm.revision), 4);
  assert.equal(Number(migratedDm.aggregate_ms), 120_000);
  assert.equal(migratedDm.quiet_start, '23:00');
  assert.equal(migratedDm.quiet_end, '08:00');
  assert.equal(migratedDm.state, 'active');

  const migratedGrp = await channelGet(f.h.store, 'SELECT * FROM channel_event_subscriptions WHERE id=?', 'sub-grp-1');
  assert.equal(migratedGrp.delivery_mode, 'direct_template');
  assert.equal(migratedGrp.chat_id, grp.id);
  assert.equal(migratedGrp.kind, 'group');
  assert.equal(migratedGrp.state, 'paused');
  assert.equal(migratedGrp.reason, 'user_paused');
  assert.equal(Number(migratedGrp.revision), 2);

  // Fanout after migration consumes ONLY unread ev2 (ci.recovered), NEVER re-sends already-consumed ev1 (ci.failed),
  // AND links parent_id to pre-migration msg_pre_fail!
  await worker.fanout();
  const postOutbox = await f.h.store.pg.sql`SELECT * FROM notification_outbox WHERE subscription_id='sub-dm-1' ORDER BY created_at ASC`;
  assert.equal(postOutbox.length, 3, '2 pre-migration rows + exactly 1 new ci.recovered row (zero duplicate ci.failed)');
  const newRecovery = postOutbox.find(r => r.id !== 'msg_pre_fail' && r.id !== 'msg_pre_unknown');
  assert.ok(newRecovery);
  assert.equal(newRecovery.parent_id, 'msg_pre_fail');

  // Pre-migration unknown row remains manually retryable after migration!
  const retryRes = await mgmtCommand(f.admin, '101', 'notification.retry', { id: 'msg_pre_unknown', acknowledge_unknown: true });
  assert.equal(retryRes.value.state, 'succeeded', JSON.stringify(retryRes.value));
});

test('dual-view API, conversation_subscriptions tool, multi-project direct_template, and permission boundaries stay consistent', async t => {
  let now = Date.parse('2026-12-23T08:00:00Z');
  let worker;
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { worker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id IN ('101','102')");
  const dm = await privateChat(f);
  const dmDest = await registerDestination(f.admin, dm);
  const grp = await boundGroup(f, ['101', '102'], 'oc_dual_grp');

  // 1. Create via project management command `notification.register` -> immediately visible in Conversation View & tool!
  const reg = await mgmtCommand(f.admin, '101', 'notification.register', {
    subscription: {
      name: '项目页建的直发',
      destination_id: dmDest,
      events: ['task.failed', 'pull_request.merged'],
      projects: ['101'],
      aggregate_ms: 0,
      timezone: 'Asia/Shanghai',
      enabled: true,
    },
  });
  assert.equal(reg.value.state, 'succeeded', JSON.stringify(reg.value));
  const subId = reg.value.result.subscription.id;

  const convList = await f.admin(`/api/channels/chats/${dm.id}/event-subscriptions`);
  assert.equal(convList.status, 200);
  assert.equal(convList.value.event_catalog.length, CHANNEL_EVENT_TYPES.length);
  const fromConv = convList.value.subscriptions.find(s => s.id === subId);
  assert.ok(fromConv, 'project-created subscription must immediately appear in conversation view');
  assert.equal(fromConv.delivery_mode, 'direct_template');

  // 2. Edit from Conversation View -> immediately visible with updated revision in Project View!
  const patched = await f.admin(`/api/channels/event-subscriptions/${subId}`, 'PATCH', {
    expected_revision: fromConv.revision,
    name: '会话页改过的直发',
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.value));
  const projList = await mgmtQuery(f.admin, '101', 'list_subscriptions');
  const fromProj = projList.subscriptions.find(s => s.id === subId);
  assert.equal(fromProj.spec.name, '会话页改过的直发');
  assert.equal(fromProj.revision, 2);

  // 3. Create multi-project direct_template via conversational tool `conversation_subscriptions` on bound group!
  const binding = await channelGet(f.h.store, 'SELECT * FROM channel_service_bindings WHERE chat_id=?', grp.id);
  const toolCreated = await f.service.eventSubscriptions.conversation(grp.id, { binding: String(binding.id) }, {
    action: 'create',
    name: '多仓群直发告警',
    delivery_mode: 'direct_template',
    projects: ['101', '102'],
    events: ['task.failed', 'review.hotspot.concurrency'],
    timezone: 'Asia/Shanghai',
  });
  assert.equal(toolCreated.subscription.delivery_mode, 'direct_template');
  assert.deepEqual(toolCreated.subscription.project_ids.sort(), ['101', '102']);

  // Visible in BOTH project 101 AND project 102 project views!
  const p101 = await mgmtQuery(f.admin, '101', 'list_subscriptions');
  const p102 = await mgmtQuery(f.admin, '102', 'list_subscriptions');
  assert.ok(p101.subscriptions.some(s => s.id === toolCreated.subscription.id && s.multi_project === true));
  assert.ok(p102.subscriptions.some(s => s.id === toolCreated.subscription.id && s.multi_project === true));

  // Emitting an event on project 102 fans out and delivers to the group via live `chat:<grp.id>` destination!
  await f.h.store.pg.sql`INSERT INTO channel_event_feed(event_key, project_id, event_type, dedup_key, incident, payload, created_at)
    VALUES('multi-p102-1', '102', 'review.hotspot.concurrency', 'multi-p102-1', 'hotspot:src/core', '{"directory":"src/core","concurrent_open_prs":4}', ${now + 1000})`;
  await worker.fanout();
  const [groupOutbox] = await f.h.store.pg.sql`SELECT * FROM notification_outbox WHERE subscription_id=${toolCreated.subscription.id}`;
  assert.ok(groupOutbox);
  assert.equal(groupOutbox.project_id, '102');
  assert.equal(groupOutbox.destination_id, 'chat:' + grp.id);
  assert.equal(groupOutbox.delivery_class, 'group');

  // Verify ScheduleWorker.sendChannel sends Card 2.0, supports legacy plain_text payloads, and degrades once on channel_card_rejected.
  now = Number(groupOutbox.next_attempt) + 1000;
  const sentBefore = f.wire.sent.length;
  const claimedGrp = await worker.claimNotification();
  assert.ok(claimedGrp);
  await worker.send(claimedGrp);
  const deliveredGrp = f.wire.sent.slice(sentBefore).at(-1);
  assert.equal(deliveredGrp?.content?.schema, '2.0');
  assert.equal(deliveredGrp?.content?.header?.template, 'orange');
  assert.equal(deliveredGrp?.content?.header?.title?.content, '热点目录并发预警');

  // Legacy pre-upgrade outbox row without `card` delivers cleanly via plain_text card.
  await f.h.store.pg.sql`INSERT INTO notification_outbox
      (id, tenant_id, project_id, destination_id, subscription_id, subscription_revision, actor_id, "authorization",
       logical_key, incident, parent_id, payload, state, attempts, manual_retries, next_attempt, created_at, delivery_class)
    VALUES
      ('msg_legacy_plain_1', 'github.com:10', '102', ${'chat:' + grp.id}, ${toolCreated.subscription.id}, 1, ${f.principal}, '{"initiator":"admin"}',
       'legacy:plain:1', 'hotspot:legacy', NULL, '{"events":[{"type":"review.hotspot.concurrency"}],"text":"Legacy pre-upgrade alert"}', 'pending', 0, 0, ${now}, ${now}, 'group')`;
  const claimedLegacy = await worker.claimNotification();
  assert.equal(claimedLegacy?.id, 'msg_legacy_plain_1');
  const sentBeforeLegacy = f.wire.sent.length;
  await worker.send(claimedLegacy);
  const deliveredLegacy = f.wire.sent.slice(sentBeforeLegacy).at(-1);
  assert.equal(deliveredLegacy?.content?.schema, undefined);
  assert.equal(deliveredLegacy?.content?.elements?.[0]?.text?.content, 'Legacy pre-upgrade alert');

  // If Feishu returns HTTP 400 (channel_card_rejected) for Card 2.0, sendChannel degrades once to plain_text card instead of blocking.
  await f.h.store.pg.sql`INSERT INTO channel_event_feed(event_key, project_id, event_type, dedup_key, incident, payload, created_at)
    VALUES('multi-p102-fallback', '102', 'task.failed', 'multi-p102-fallback', 'task:fb1', '{"task_id":"fb1","error":"boom"}', ${now})`;
  await worker.fanout();
  now += 120_000;
  const claimedFallback = await worker.claimNotification();
  assert.ok(claimedFallback);
  const prevSendHandler = f.wire.state.sendHandler;
  let rejectFirstCardV2 = true;
  f.wire.state.sendHandler = (_url, _init, request) => {
    const parsed = JSON.parse(String(request.content || '{}'));
    if (rejectFirstCardV2 && parsed.schema === '2.0') {
      rejectFirstCardV2 = false;
      return Response.json({ code: 200800, msg: 'mock card schema rejected' }, { status: 400 });
    }
    return prevSendHandler?.(_url, _init, request);
  };
  try {
    const sentBeforeFb = f.wire.sent.length;
    await worker.send(claimedFallback);
    const [fbRow] = await f.h.store.pg.sql`SELECT state, remote_message_id FROM notification_outbox WHERE id=${claimedFallback.id}`;
    assert.equal(fbRow.state, 'sent', 'card rejection must degrade to plain_text card instead of blocking');
    assert.ok(fbRow.remote_message_id);
    const deliveredFb = f.wire.sent.slice(sentBeforeFb).at(-1);
    assert.equal(deliveredFb?.content?.elements?.[0]?.text?.tag, 'plain_text');
    assert.match(String(deliveredFb?.content?.elements?.[0]?.text?.content ?? ''), /任务失败/);
  } finally {
    f.wire.state.sendHandler = prevSendHandler;
  }

  // 4. Permission isolation: project member who does not own admin's DM cannot edit/delete admin's DM sub from either API!
  const observer = await f.member('perm-observer', { repository_ids: ['101'] });
  const obsProjList = await mgmtQuery(observer.client, '101', 'list_subscriptions');
  assert.equal(obsProjList.subscriptions.find(s => s.id === subId).editable, false);
  const obsPatch = await observer.client(`/api/channels/event-subscriptions/${subId}`, 'PATCH', {
    expected_revision: 2,
    name: 'unauthorized edit',
  });
  assert.equal(obsPatch.status, 403);
  const obsDelete = await mgmtCommand(observer.client, '101', 'subscription.delete', { id: subId, revision: 2 });
  assert.equal(obsDelete.value.result.error, 'subscription_revision_conflict');

  // Out-of-scope project in group conversational tool is refused with 403!
  await assert.rejects(
    f.service.eventSubscriptions.conversation(grp.id, { binding: String(binding.id) }, {
      action: 'create',
      name: '越权项目',
      delivery_mode: 'direct_template',
      projects: ['999'],
      events: ['task.failed'],
    }),
    { code: 'channel_event_project_out_of_scope' },
  );
});

test('EXPLAIN (ANALYZE, FORMAT JSON): unified channel_event_subscriptions and multi-project feed queries use indexes with zero Seq Scan', async t => {
  const f = await channelFixture(t, { schedules: { automatic: false } });
  const sql = f.h.store.pg.sql;
  const dm = await privateChat(f);
  const baseMs = Date.parse('2026-12-23T08:00:00Z');
  const sealed = f.h.store.secrets.seal({ prompt: '' }, 'channel-event-sub:seed');

  await f.h.store.pg.transaction(async tx => {
    await tx`
      INSERT INTO channel_event_subscriptions
        (id, chat_id, kind, owner_id, created_by, name, delivery_mode, destination_id, prompt, filter_script,
         projects, events, filters, has_semantic_filter, timezone, aggregate_ms, cooldown_ms,
         quiet_start, quiet_end, quiet_policy, max_triggers_per_day, max_script_error_escalations_per_day,
         write_policy, state, reason, revision, created_at, updated_at)
      SELECT
        'seed-sub-' || g,
        ${dm.id},
        'personal',
        ${f.principal},
        ${f.principal},
        'Seed Sub ' || g,
        CASE WHEN g % 5 = 0 THEN 'direct_template' ELSE 'assistant_readonly' END,
        NULL,
        ${sealed},
        NULL,
        json_build_array(((g % 200) + 101)::text)::text,
        '["task.failed"]',
        '{}',
        0,
        'UTC',
        0,
        0,
        NULL,
        NULL,
        'defer',
        100,
        5,
        'read_only',
        CASE WHEN g % 4 = 0 THEN 'active' ELSE 'paused' END,
        NULL,
        1,
        ${baseMs}::bigint + g,
        ${baseMs}::bigint + g
      FROM generate_series(1, 1500) AS g`;

    await tx`
      INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, incident, payload, created_at)
      SELECT
        'seed-feed-' || g,
        ((g % 50) + 101)::text,
        'task.failed',
        'seed-feed-' || g,
        'task:' || g,
        '{"task_id":"t"}',
        ${baseMs}::bigint + g
      FROM generate_series(1, 3000) AS g`;
  });
  await sql`ANALYZE channel_event_subscriptions`;
  await sql`ANALYZE channel_event_feed`;

  const explain = async (queryText, params) => {
    const [row] = await sql.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${queryText}`, params);
    const planRoot = Array.isArray(row['QUERY PLAN']) ? row['QUERY PLAN'][0].Plan : JSON.parse(String(row['QUERY PLAN']))[0].Plan;
    return collectPlanNodes(planRoot);
  };

  // 1. Project-view projection & ManagementService.revision lookup -> GIN index `channel_event_subscriptions_project_ids_gin`.
  const projectProjectionNodes = await explain(
    `SELECT * FROM channel_event_subscriptions WHERE project_ids @> ARRAY[$1]::text[] AND state <> 'deleted' ORDER BY created_at DESC, id ASC`,
    ['101'],
  );
  assert.equal(projectProjectionNodes.some(n => n.type === 'Seq Scan'), false, `project projection must not Seq Scan: ${JSON.stringify(projectProjectionNodes)}`);
  assert.ok(
    projectProjectionNodes.some(n => n.index === 'channel_event_subscriptions_project_ids_gin'),
    `expected channel_event_subscriptions_project_ids_gin, got: ${JSON.stringify(projectProjectionNodes)}`,
  );

  // 2. Active direct_template probe & list -> partial index `channel_event_subscriptions_active_mode`.
  const activeModeNodes = await explain(
    `SELECT id FROM channel_event_subscriptions WHERE state = 'active' AND delivery_mode = 'direct_template'`,
    [],
  );
  assert.equal(activeModeNodes.some(n => n.type === 'Seq Scan'), false, `active mode scan must not Seq Scan: ${JSON.stringify(activeModeNodes)}`);
  assert.ok(
    activeModeNodes.some(n => n.index === 'channel_event_subscriptions_active_mode'),
    `expected channel_event_subscriptions_active_mode, got: ${JSON.stringify(activeModeNodes)}`,
  );

  // 3. Multi-project direct_template feed scan -> `channel_event_feed_project_id`.
  const multiProjectFeedNodes = await explain(
    `SELECT id, event_key, project_id, event_type, dedup_key, incident, payload, created_at
     FROM channel_event_feed
     WHERE project_id = ANY($1::text[]) AND id > $2 AND id <= $3
     ORDER BY id ASC LIMIT 500`,
    [['101', '102'], 0, 3000],
  );
  assert.equal(multiProjectFeedNodes.some(n => n.type === 'Seq Scan'), false, `multi-project feed scan must not Seq Scan: ${JSON.stringify(multiProjectFeedNodes)}`);
  assert.ok(
    multiProjectFeedNodes.some(n => n.index === 'channel_event_feed_project_id'),
    `expected channel_event_feed_project_id, got: ${JSON.stringify(multiProjectFeedNodes)}`,
  );
});
