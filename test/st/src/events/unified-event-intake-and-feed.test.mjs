import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CHANNEL_SUBSCRIPTIONS_CONSUMER_ID,
  fromChannelEventItem,
  notificationSubscriptionConsumerId,
  validateEventEnvelope,
} from '../../../../dist/events/index.js';
import { executeTaskSubscriptionTool } from '../../../../dist/tasks/event-subscriptions.js';
import { recordWorkflowRunMetadata } from '../../../../dist/triggers/storage.js';
import { saveEventTrigger } from '../../../../dist/triggers/service.js';
import { recordBotWorkflowDispatch } from '../../../../dist/tasks/workflow-dispatch.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { randomId } from '../../../../dist/core/security.js';
import { channelFixture, privateChat, registerDestination } from '../../../fixtures/channel-fixture.mjs';
import { seed } from '../../../fixtures/store.mjs';
import { copyGet } from '../../../fixtures/identity-copies.mjs';

function collectPlanNodes(plan, out = []) {
  if (!plan || typeof plan !== 'object') return out;
  if (typeof plan['Node Type'] === 'string') {
    out.push({
      type: plan['Node Type'],
      relation: plan['Relation Name'] ?? null,
      index: plan['Index Name'] ?? null,
    });
  }
  if (Array.isArray(plan.Plans)) {
    for (const child of plan.Plans) collectPlanNodes(child, out);
  }
  return out;
}

async function command(f, operation, args) {
  const { value } = await f.admin('/api/management/query', 'POST', { operation: 'list_schedules', target: { project_id: '101' }, arguments: {} });
  const key = randomId();
  return f.admin('/api/management/commands', 'POST', {
    operation,
    target: { project_id: '101' },
    arguments: args,
    expected_revision: value.revision,
    idempotency_key: key,
    source_conversation: 'unified-feed-test',
    source_message: key,
  });
}

test('single-pass webhook intake executes workflow_job enrichment lookups at most once across all downstream consumers', async t => {
  let now = Date.parse('2026-12-23T08:00:00Z');
  let scheduleWorker;
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { scheduleWorker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  const dm = await privateChat(f);

  // 1. Seed a waiting task with a workflow_job subscription (non-matching job so Stage 1 fast path evaluates facts).
  await seed(
    f.h.store,
    `INSERT INTO tasks(id, repository_id, kind, status, summary, input, created_at, updated_at)
     VALUES('t-wait-1', '101', 'task.request', 'waiting_event', 'Wait for job', '{}', ?, ?)`,
    new Date(now).toISOString(),
    new Date(now).toISOString(),
  );
  const createdSub = await executeTaskSubscriptionTool(
    f.h.store,
    { id: 't-wait-1', repository_id: '101', status: 'waiting_event', kind: 'task.request' },
    'subscribe_event',
    {
      events: ['workflow_job'],
      hints: { workflow: 'ci.yml', job_name: 'e2e-*' },
      timeout_seconds: 3600,
      release_slot: false,
      note: 'Wait for E2E job',
    },
  );
  assert.equal(createdSub.subscribed, true, JSON.stringify(createdSub));

  // 2. Seed an active project event trigger for workflow_job with exclude_bot_dispatched=true.
  const adminActor = resolvePrincipalActor(f.h.store, f.principal, 'github.com:10', '101');
  await saveEventTrigger(
    f.h.store,
    adminActor,
    '101',
    {
      name: 'Job Failure Trigger',
      event: 'workflow_job',
      enabled: true,
      filters: { workflow: '.github/workflows/ci.yml', job_name: 'unit-*', conclusions: ['failure'] },
      guardrails: { exclude_bot_dispatched: true, cooldown_ms: 0, max_runs_per_day: 20, concurrency: 2 },
      task: { instruction: 'Inspect job logs and report root cause', summary_template: 'Investigate unit failure', writes: [] },
    },
    () => now,
  );

  // 3. Seed an active Feishu channel subscription watching workflow_job.completed.
  const createChanSub = await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions', 'POST', {
    name: 'Job alerts',
    prompt: 'Report failed unit jobs',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['workflow_job.completed'],
    filters: { workflow: 'ci.yml', conclusions: ['failure'] },
    enabled: true,
  });
  assert.equal(createChanSub.status, 201, JSON.stringify(createChanSub.value));

  // 4. Pre-populate workflow_run_metadata (from earlier workflow_run.requested) and a bot_workflow_dispatches row.
  await recordWorkflowRunMetadata(f.h.store, '101', 'workflow_run', {
    action: 'requested',
    workflow: { name: 'CI', path: '.github/workflows/ci.yml' },
    workflow_run: {
      id: 77001,
      name: 'CI',
      display_title: 'CI Nightly #77',
      event: 'workflow_dispatch',
      head_branch: 'main',
      pull_requests: [{ number: 88 }],
    },
  }, now - 5_000);
  await recordBotWorkflowDispatch(f.h.store, {
    repositoryId: '101',
    taskId: 't-origin-1',
    source: 'task',
    dispatchKey: 'task:t-origin-1:dispatch-1',
    workflow: '.github/workflows/ci.yml',
    ref: 'main',
    runId: 77001,
    dispatchedAtMs: now - 10_000,
    state: 'sent',
  });

  // 5. Instrument SQL queries executed during a single workflow_job.completed webhook delivery.
  const protoSqlDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(f.h.store.pg), 'sql');
  const sqlTexts = [];
  const wrappedProxies = new WeakSet();
  const wrapSql = (fn) => {
    if (!fn || wrappedProxies.has(fn)) return fn;
    const proxy = new Proxy(fn, {
      apply(target, thisArg, argArray) {
        if (Array.isArray(argArray[0])) {
          sqlTexts.push(argArray[0].join('?'));
        }
        return Reflect.apply(target, thisArg, argArray);
      },
      get(target, prop, receiver) {
        if (prop === 'unsafe') {
          return (text, params) => {
            sqlTexts.push(String(text));
            return target.unsafe(text, params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    wrappedProxies.add(proxy);
    return proxy;
  };
  const origTx = f.h.store.pg.transaction.bind(f.h.store.pg);
  Object.defineProperty(f.h.store.pg, 'sql', {
    configurable: true,
    get() {
      return wrapSql(protoSqlDesc.get.call(this));
    },
  });
  f.h.store.pg.transaction = (fn, opts) => origTx(txSql => fn(wrapSql(txSql)), opts);

  try {
    const res = await f.h.hook(
      f.a.path,
      f.a.secret,
      'del-wf-job-single-pass',
      {
        action: 'completed',
        repository: { id: 101, full_name: 'agent-test-zone/admin-fixture-101', owner: { id: 10 } },
        sender: { login: 'github-actions[bot]' },
        workflow_job: {
          id: 99001,
          run_id: 77001,
          name: 'unit-node',
          workflow_name: 'CI',
          status: 'completed',
          conclusion: 'failure',
          head_branch: 'main',
          head_sha: '0123456789abcdef0123456789abcdef01234567',
          runner_name: 'arm64-1',
          html_url: 'https://github.com/agent-test-zone/admin-fixture-101/actions/runs/77001/job/99001',
          started_at: '2026-12-23T07:55:00Z',
          completed_at: '2026-12-23T08:00:00Z',
        },
      },
      { 'X-GitHub-Event': 'workflow_job' },
    );
    assert.equal(res.status, 200);
  } finally {
    delete f.h.store.pg.sql;
    delete f.h.store.pg.transaction;
  }

  // Assert ZERO duplicate metadata/enrichment lookups across all downstream consumers!
  const workflowMetaSelects = sqlTexts.filter(q => /FROM\s+workflow_run_metadata\b/i.test(q));
  const scheduleGuardLookups = sqlTexts.filter(q => /FROM\s+actions_schedule_guard_dispatches\b/i.test(q));
  const botDispatchLookups = sqlTexts.filter(q => /FROM\s+bot_workflow_dispatches\b/i.test(q));

  assert.equal(workflowMetaSelects.length, 1, `resolveWorkflowJobMetadata must query workflow_run_metadata once, saw ${workflowMetaSelects.length}`);
  assert.equal(scheduleGuardLookups.length, 1, `findScheduleGuardFallbackByRunId must query actions_schedule_guard_dispatches once, saw ${scheduleGuardLookups.length}`);
  assert.equal(botDispatchLookups.length, 1, `matchBotDispatchedWebhook must query bot_workflow_dispatches once, saw ${botDispatchLookups.length}`);

  // Verify downstream consumers received the identical enriched metadata:
  // (a) Project event trigger skipped as bot_dispatched (proving it saw the single-pass botDispatch + resolved workflow_path).
  const [triggerRun] = await f.h.store.pg.sql`SELECT status, reason FROM project_event_trigger_runs WHERE dedup_key='workflow_job:99001'`;
  assert.equal(triggerRun.status, 'skipped_bot_dispatched');

  // (b) Channel event feed ingested enriched workflow_job.completed with resolved workflow_path, display_title, bot_dispatched=true.
  const [feedRow] = await f.h.store.pg.sql`SELECT project_id, event_type, dedup_key, payload, created_at FROM channel_event_feed WHERE event_type='workflow_job.completed' AND dedup_key='workflow_job:99001'`;
  assert.ok(feedRow, 'workflow_job.completed must be ingested into channel_event_feed');
  const feedPayload = JSON.parse(String(feedRow.payload));
  assert.equal(feedPayload.workflow_path, '.github/workflows/ci.yml');
  assert.equal(feedPayload.display_title, 'CI Nightly #77');
  assert.equal(feedPayload.trigger_event, 'workflow_dispatch');
  assert.equal(feedPayload.bot_dispatched, true);
  assert.equal(feedPayload.bot_dispatch_task_id, 't-origin-1');
  const check = validateEventEnvelope(fromChannelEventItem({
    project_id: String(feedRow.project_id),
    event_type: String(feedRow.event_type),
    dedup_key: String(feedRow.dedup_key),
    created_at: Number(feedRow.created_at),
    payload: feedPayload,
  }, f.h.store));
  assert.equal(check.valid, true, check.errors.join('; '));

  assert.ok(scheduleWorker);
});

test('unified event feed serves concurrent multi-consumer cursors, ci.failed->ci.recovered, and merged task.failed trigger', async t => {
  let now = Date.parse('2026-12-23T09:00:00Z');
  let scheduleWorker;
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { scheduleWorker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  const dm = await privateChat(f);
  const destination = await registerDestination(f.admin, dm);

  // Register both consumers: (1) notification_subscription (ScheduleWorker), (2) channel_event_subscription (ChannelService).
  const notifSubRes = await command(f, 'notification.register', {
    subscription: {
      name: 'CI & Task 告警',
      destination_id: destination,
      events: ['ci.failed', 'ci.recovered', 'task.failed'],
      projects: ['101'],
      aggregate_ms: 0,
      timezone: 'UTC',
      enabled: true,
    },
  });
  assert.equal(notifSubRes.value.state, 'succeeded', JSON.stringify(notifSubRes.value));
  const notifSubId = notifSubRes.value.result.subscription.id;

  const chanSubRes = await f.admin('/api/channels/chats/' + dm.id + '/event-subscriptions', 'POST', {
    name: 'CI 完成汇报',
    prompt: '总结 CI 完成结果',
    projects: ['agent-test-zone/admin-fixture-101'],
    events: ['workflow_run.completed'],
    filters: {},
    enabled: true,
  });
  assert.equal(chanSubRes.status, 201);

  const repo = { id: 101, full_name: 'agent-test-zone/admin-fixture-101', owner: { id: 10 } };
  const sendRun = (deliveryId, runId, conclusion, attempt = 1) => f.h.hook(
    f.a.path,
    f.a.secret,
    deliveryId,
    {
      action: 'completed',
      repository: repo,
      sender: { login: 'github-actions[bot]' },
      workflow: { name: 'CI', path: '.github/workflows/ci.yml' },
      workflow_run: {
        id: runId,
        name: 'CI',
        display_title: 'CI #' + runId,
        run_number: 1,
        run_attempt: attempt,
        status: 'completed',
        conclusion,
        event: 'push',
        head_branch: 'main',
        head_sha: '0123456789abcdef0123456789abcdef01234567',
        html_url: `https://github.com/agent-test-zone/admin-fixture-101/actions/runs/${runId}`,
      },
    },
    { 'X-GitHub-Event': 'workflow_run' },
  );

  // 1. Success without prior failure emits workflow_run.completed ONLY, NOT ci.recovered.
  assert.equal((await sendRun('del-ok-first', 6001, 'success')).status, 200);
  const ciBefore = await f.h.store.pg.sql`SELECT event_type FROM channel_event_feed WHERE event_type LIKE 'ci.%'`;
  assert.equal(ciBefore.length, 0);

  // 2. Failure emits ci.failed + workflow_run.completed; subsequent success for same run_id emits ci.recovered!
  assert.equal((await sendRun('del-fail-1', 6002, 'failure', 1)).status, 200);
  assert.equal((await sendRun('del-recover-1', 6002, 'success', 2)).status, 200);
  const ciRows = await f.h.store.pg.sql`SELECT event_type, incident FROM channel_event_feed WHERE event_type LIKE 'ci.%' ORDER BY id`;
  assert.deepEqual(
    ciRows.map(r => ({ event_type: String(r.event_type), incident: String(r.incident) })),
    [
      { event_type: 'ci.failed', incident: 'ci:workflow_run:6002' },
      { event_type: 'ci.recovered', incident: 'ci:workflow_run:6002' },
    ],
  );

  // 3. Task transition to failed triggers single merged `channel_event_tasks_on_change`: writes BOTH task.failed AND task queue row.
  await seed(
    f.h.store,
    `INSERT INTO tasks(id, repository_id, kind, status, summary, input, attempt, created_at, updated_at)
     VALUES('t-fail-merged', '101', 'task.request', 'running', 'Broken task', '{}', 1, ?, ?)`,
    new Date(now).toISOString(),
    new Date(now).toISOString(),
  );
  await f.h.store.pg.sql`UPDATE tasks SET status='failed', error_code='runner_crash' WHERE id='t-fail-merged'`;
  const [taskFailedRow] = await f.h.store.pg.sql`SELECT id, event_type, incident, payload FROM channel_event_feed WHERE event_type='task.failed' AND incident='task:t-fail-merged'`;
  assert.ok(taskFailedRow, 'merged tasks trigger must write task.failed atomically into channel_event_feed');
  assert.equal(JSON.parse(String(taskFailedRow.payload)).error, 'runner_crash');
  const [taskQueueRow] = await f.h.store.pg.sql`SELECT task_id, task_status FROM channel_event_task_queue WHERE task_id='t-fail-merged'`;
  assert.ok(taskQueueRow, 'merged tasks trigger must also enqueue into channel_event_task_queue');

  // 4. Fan out BOTH independent consumers concurrently!
  await Promise.all([
    scheduleWorker.fanout(),
    f.service.eventSubscriptions.fanOut(),
  ]);
  // Drain any post-enrichment rows (e.g. task.completed added by processPendingTaskChannelEvents) to confirm full convergence.
  await scheduleWorker.fanout();

  // Verify independent cursors in `event_feed_cursors` both advanced to at least the task.failed event and converged to high-water mark.
  const [maxRow] = await f.h.store.pg.sql`SELECT max(id) AS max_id FROM channel_event_feed`;
  const maxId = Number(maxRow.max_id);
  const [chanCursor] = await f.h.store.pg.sql`SELECT sequence FROM event_feed_cursors WHERE consumer_id=${CHANNEL_SUBSCRIPTIONS_CONSUMER_ID}`;
  const [notifCursor] = await f.h.store.pg.sql`SELECT sequence FROM event_feed_cursors WHERE consumer_id=${notificationSubscriptionConsumerId(notifSubId)}`;
  assert.ok(Number(chanCursor.sequence) >= Number(taskFailedRow.id));
  assert.ok(Number(notifCursor.sequence) >= Number(taskFailedRow.id));
  assert.equal(Number(notifCursor.sequence), maxId);

  // Verify notification_outbox received ci.failed, ci.recovered (with parent_id pointing to ci.failed), and task.failed!
  const outbox = await f.h.store.pg.sql`SELECT id, incident, parent_id, payload FROM notification_outbox WHERE subscription_id=${notifSubId} ORDER BY created_at, id`;
  assert.equal(outbox.length, 3, `expected 3 outbox notifications (ci.failed, ci.recovered, task.failed), got ${outbox.length}`);
  const ciFailMsg = outbox.find(r => JSON.parse(String(r.payload)).events[0].type === 'ci.failed');
  const ciRecMsg = outbox.find(r => JSON.parse(String(r.payload)).events[0].type === 'ci.recovered');
  const taskFailMsg = outbox.find(r => JSON.parse(String(r.payload)).events[0].type === 'task.failed');
  assert.ok(ciFailMsg && ciRecMsg && taskFailMsg);
  assert.equal(ciRecMsg.parent_id, ciFailMsg.id, 'ci.recovered must link parent_id to original ci.failed notification');

  // Verify channel_event_deliveries received ONLY the 3 workflow_run.completed events (never alert events).
  const chanDeliveries = await f.h.store.pg.sql`SELECT event_type FROM channel_event_deliveries WHERE subscription_id=${chanSubRes.value.subscription.id}`;
  assert.equal(chanDeliveries.length, 3);
  assert.ok(chanDeliveries.every(d => d.event_type === 'workflow_run.completed'));

  // 5. Verify EVERY single row in `channel_event_feed` validates strictly against Draft 2020-12 Event JSON Schema!
  const allFeed = await f.h.store.pg.sql`SELECT project_id, event_type, dedup_key, payload, created_at FROM channel_event_feed ORDER BY id`;
  assert.ok(allFeed.length >= 6);
  for (const row of allFeed) {
    const env = fromChannelEventItem({
      project_id: String(row.project_id),
      event_type: String(row.event_type),
      dedup_key: String(row.dedup_key),
      created_at: Number(row.created_at),
      payload: JSON.parse(String(row.payload)),
    }, f.h.store);
    const check = validateEventEnvelope(env);
    assert.equal(check.valid, true, `unified feed row ${row.event_type} failed schema validation: ${check.errors.join('; ')}`);
  }

  // Verify legacy schedule_events received ZERO new writes.
  assert.equal(copyGet(f.h.store, 'SELECT count(*) n FROM schedule_events').n, 0);
});

test('migration 0086 backfills unread/recent schedule_events and maps notification subscription cursors seamlessly', async t => {
  // Anchor seeded schedule_events relative to wall clock because migration 0086 filters recent rows against PostgreSQL clock_timestamp() - 14 days.
  let now = Date.now();
  let scheduleWorker;
  const f = await channelFixture(t, {
    channels: { clock: () => now },
    schedules: { clock: () => now, automatic: false },
    onSchedules: s => { scheduleWorker = s; },
  });
  await seed(f.h.store, "UPDATE policies SET enabled=1 WHERE repository_id='101'");
  const dm = await privateChat(f);
  const destination = await registerDestination(f.admin, dm);

  // Simulate pre-0086 legacy state directly in PostgreSQL so explicit sequence=10,11 are preserved verbatim.
  await f.h.store.pg.sql`
    INSERT INTO schedule_events(sequence, event_key, project_id, type, incident, payload, created_at)
    VALUES
      (10, 'ci:legacy-fail', '101', 'ci.failed', 'ci:workflow_run:8888', ${JSON.stringify({ run_id: 8888, conclusion: 'failure', delivery_id: 'legacy-fail' })}, ${now - 3600_000}),
      (11, 'task:legacy-unread:1', '101', 'task.failed', 'task:legacy-unread', ${JSON.stringify({ task_id: 'legacy-unread', status: 'failed', error: 'oom' })}, ${now - 1800_000})`;
  await f.h.store.pg.sql`
    INSERT INTO notification_subscriptions(id, tenant_id, project_id, principal_id, spec, revision, state, reason, event_cursor, created_at, updated_at)
    VALUES (
      'sub-legacy-1',
      'github.com:10',
      '101',
      ${f.principal},
      ${JSON.stringify({ name: 'Legacy Sub', destination_id: destination, events: ['task.failed', 'ci.failed', 'ci.recovered'], projects: ['101'], aggregate_ms: 0, timezone: 'UTC', enabled: true })},
      1,
      'active',
      NULL,
      10,
      ${now - 7200_000},
      ${now - 7200_000}
    )`;
  await f.h.store.pg.sql`DELETE FROM event_feed_cursors WHERE consumer_id='notification_subscriptions:sub-legacy-1'`;

  // Execute the idempotent 0086 migration SQL directly to verify backfill & cursor mapping behavior.
  const migrationSql = readFileSync(resolve('db/migrations/control/0086_unified_platform_event_feed.sql'), 'utf8');
  await f.h.store.pg.sql.unsafe(migrationSql).simple();

  // Both legacy events were backfilled, and sub-legacy-1 cursor was mapped right before the unread seq=11 event (skipping already-consumed seq=10).
  const backfilled = await f.h.store.pg.sql`SELECT id, event_key, event_type, incident FROM channel_event_feed WHERE event_key IN ('ci:legacy-fail', 'task:legacy-unread:1') ORDER BY id`;
  assert.equal(backfilled.length, 2);
  await scheduleWorker.fanout();

  const [subAfter] = await f.h.store.pg.sql`SELECT state, reason, event_cursor FROM notification_subscriptions WHERE id='sub-legacy-1'`;
  const [curAfter] = await f.h.store.pg.sql`SELECT sequence FROM event_feed_cursors WHERE consumer_id='notification_subscriptions:sub-legacy-1'`;
  const outbox = await f.h.store.pg.sql`SELECT incident, payload FROM notification_outbox WHERE subscription_id='sub-legacy-1'`;
  assert.equal(
    outbox.length,
    1,
    `only the unread legacy event (seq=11) should be fanned out, not already-read seq=10; sub=${JSON.stringify(subAfter)} cur=${JSON.stringify(curAfter)} backfilled=${JSON.stringify(backfilled)}`,
  );
  assert.equal(outbox[0].incident, 'task:legacy-unread');

  // A post-upgrade success webhook for run 8888 sees the backfilled ci.failed incident in channel_event_feed and emits ci.recovered!
  const rec = await f.h.hook(
    f.a.path,
    f.a.secret,
    'del-post-upgrade-recover',
    {
      action: 'completed',
      repository: { id: 101, full_name: 'agent-test-zone/admin-fixture-101', owner: { id: 10 } },
      workflow_run: { id: 8888, run_attempt: 2, status: 'completed', conclusion: 'success', name: 'CI' },
    },
    { 'X-GitHub-Event': 'workflow_run' },
  );
  assert.equal(rec.status, 200);
  const [recoveredRow] = await f.h.store.pg.sql`SELECT event_type, incident FROM channel_event_feed WHERE event_type='ci.recovered' AND incident='ci:workflow_run:8888'`;
  assert.ok(recoveredRow, 'post-upgrade ci.recovered must detect backfilled ci.failed via channel_event_feed_incident index');
});

test('EXPLAIN (ANALYZE, FORMAT JSON): unified event feed queries use indexes with zero sequential scans', async t => {
  const f = await channelFixture(t, { schedules: { automatic: false } });
  const sql = f.h.store.pg.sql;
  const baseMs = Date.parse('2026-12-23T08:00:00Z');

  // Seed 3,000 events across 50 projects and multiple event types + 1,000 consumer cursors in a single transaction.
  await f.h.store.pg.transaction(async tx => {
    await tx`
      INSERT INTO channel_event_feed (event_key, project_id, event_type, dedup_key, incident, payload, created_at)
      SELECT
        'seed:' || g,
        ((g % 50) + 101)::text,
        CASE
          WHEN g % 25 = 0 THEN 'ci.failed'
          WHEN g % 10 = 0 THEN 'task.failed'
          ELSE 'workflow_run.completed'
        END,
        'seed:' || g,
        CASE WHEN g % 25 = 0 THEN 'ci:workflow_run:' || g ELSE NULL END,
        '{"seed":true}',
        ${baseMs}::bigint + g
      FROM generate_series(1, 3000) AS g`;
    await tx`
      INSERT INTO event_feed_cursors (consumer_id, sequence, updated_at)
      SELECT 'notification_subscriptions:sub-' || g, g * 10, ${baseMs}::bigint
      FROM generate_series(1, 1000) AS g
      ON CONFLICT (consumer_id) DO NOTHING`;
  });
  await sql`ANALYZE channel_event_feed`;
  await sql`ANALYZE event_feed_cursors`;

  const explain = async (queryText, params) => {
    const [row] = await sql.unsafe(`EXPLAIN (ANALYZE, FORMAT JSON) ${queryText}`, params);
    const planRoot = Array.isArray(row['QUERY PLAN']) ? row['QUERY PLAN'][0].Plan : JSON.parse(String(row['QUERY PLAN']))[0].Plan;
    return collectPlanNodes(planRoot);
  };

  // 1. Per-project cursor scan (`ScheduleWorker.fanout`) -> uses `channel_event_feed_project_id`.
  const projectScanNodes = await explain(
    `SELECT id, event_key, project_id, event_type, incident, payload, created_at
     FROM channel_event_feed
     WHERE project_id = $1 AND id > $2 AND id <= $3
     ORDER BY id ASC LIMIT 500`,
    ['101', 0, 3000],
  );
  assert.equal(projectScanNodes.some(n => n.type === 'Seq Scan'), false, `project scan must not Seq Scan: ${JSON.stringify(projectScanNodes)}`);
  assert.ok(
    projectScanNodes.some(n => n.index === 'channel_event_feed_project_id'),
    `expected channel_event_feed_project_id index, got: ${JSON.stringify(projectScanNodes)}`,
  );

  // 2. CI recovery prior-failure lookup (`recordCiFeedEventFromWebhook`) -> uses partial index `channel_event_feed_incident`.
  const incidentNodes = await explain(
    `SELECT 1 FROM channel_event_feed
     WHERE project_id = $1 AND event_type = 'ci.failed' AND incident = $2
     LIMIT 1`,
    ['101', 'ci:workflow_run:1500'],
  );
  assert.equal(incidentNodes.some(n => n.type === 'Seq Scan'), false, `incident lookup must not Seq Scan: ${JSON.stringify(incidentNodes)}`);
  assert.ok(
    incidentNodes.some(n => n.index === 'channel_event_feed_incident'),
    `expected channel_event_feed_incident index, got: ${JSON.stringify(incidentNodes)}`,
  );

  // 3. Global channel feed cursor scan (`ChannelEventSubscriptions.fanOut`) -> uses `channel_event_feed_pkey`.
  const globalScanNodes = await explain(
    `SELECT id, project_id, event_type, dedup_key, payload, created_at
     FROM channel_event_feed
     WHERE id > $1 AND id <= $2
     ORDER BY id ASC LIMIT 100`,
    [2200, 2400],
  );
  assert.equal(globalScanNodes.some(n => n.type === 'Seq Scan'), false, `global scan must not Seq Scan: ${JSON.stringify(globalScanNodes)}`);
  assert.ok(
    globalScanNodes.some(n => n.index === 'channel_event_feed_pkey'),
    `expected channel_event_feed_pkey index, got: ${JSON.stringify(globalScanNodes)}`,
  );

  // 4. Multi-consumer cursor lookup (`event_feed_cursors`) -> uses `event_feed_cursors_pkey`.
  const cursorNodes = await explain(
    `SELECT sequence FROM event_feed_cursors WHERE consumer_id = $1`,
    ['notification_subscriptions:sub-25'],
  );
  assert.equal(cursorNodes.some(n => n.type === 'Seq Scan'), false, `cursor lookup must not Seq Scan: ${JSON.stringify(cursorNodes)}`);
  assert.ok(
    cursorNodes.some(n => n.index === 'event_feed_cursors_pkey'),
    `expected event_feed_cursors_pkey index, got: ${JSON.stringify(cursorNodes)}`,
  );
});
