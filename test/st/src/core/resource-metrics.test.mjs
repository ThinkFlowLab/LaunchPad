import test from 'node:test';
import assert from 'node:assert/strict';
import { ResourceMetrics, RESOURCE_RETENTION_MS } from '../../../../dist/core/resource-metrics.js';
import { StorageReport } from '../../../../dist/app/storage.js';
import { openStore, seed } from '../../../fixtures/store.mjs';
import { harness, setup } from '../../../fixtures/helpers.mjs';

const MINUTE = 60_000, GIB = 1024 ** 3, start = Date.parse('2026-12-28T10:00:00.000Z');
const iso = ms => new Date(ms).toISOString();

// A manager whose counters move with the clock: the host is busy a quarter of the time, each container uses `cores`.
function managerAt(clock, containers) {
  const state = { failure: null, containers };
  return { state, async call(method, path) {
    assert.equal(method + ' ' + path, 'GET /v1/metrics');
    if (state.failure) throw state.failure;
    const ticks = clock.now / 10;
    return { nodes: [{ node_id: 'local', node_name: 'main', sampled_at: iso(clock.now), host: { cpus: 8, cpu_total: ticks * 8, cpu_idle: ticks * 6, memory_total_bytes: 64 * GIB, memory_available_bytes: 48 * GIB, load: [1.5, 1, .5] },
      containers: state.containers.map(({ cores, ...row }) => ({ cpu_ns: clock.now * 1e6 * cores, read_at: iso(clock.now), memory_bytes: GIB, memory_limit_bytes: 64 * GIB, pids: 3, ...row })), projects: ['101', '102'] }] };
  } };
}
const boxes = [{ id: 'c1', kind: 'project', repository_id: '101', cpu_limit: 4, cores: .5, memory_limit_bytes: 8 * GIB }, { id: 'c2', kind: 'service', service: 'postgres', cores: .25 },
  { id: 'c3', kind: 'assistant', cores: .1 }, { id: 'c4', kind: 'assistant', cores: .2 }];

async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 21)), clock = { now: start }, manager = managerAt(clock, boxes);
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
  await seed(store, "INSERT INTO endpoints(id,account_id,secret) VALUES('e1','a',?)", store.secrets.seal({ value: 'secret' }, 'endpoint:e1'));
  await seed(store, "INSERT INTO repositories VALUES('101','org/alpha','10','a'),('102','org/beta','10','a')");
  const metrics = new ResourceMetrics({ store, manager, now: () => clock.now });
  const run = async (minutes, target = metrics) => { for (let i = 0; i < minutes; i++) { clock.now += MINUTE; await target.sample(); } };
  return { store, clock, manager, metrics, run, sql: store.pg.sql };
}
const task = (sql, id, status, at) => sql`INSERT INTO tasks(id, repository_id, kind, status, summary, object_number, created_at, updated_at) VALUES (${id}, '101', 'review.issue', ${status}, 'x', 1, ${iso(at)}, ${iso(at)})`;
async function delivery(sql, id, at, inbox = null) {
  await sql`INSERT INTO deliveries(id, account_id, endpoint_id, repository_id, delivery_id, event, route, status, duplicate, received_at, http_status, request_headers, payload, body_complete, response)
    VALUES (${id}, 'a', 'e1', '101', ${id}, 'issues', '/hooks/github', 'accepted', 0, ${iso(at)}, 200, '{}', ${Buffer.from('{}')}, 1, '{}')`;
  if (inbox) await sql`INSERT INTO webhook_inbox(delivery_record_id, queue_key, account_id, endpoint_id, repository_id, delivery_id, event, action, state, attempts, next_attempt_at, created_at, updated_at)
    VALUES (${id}, ${id}, 'a', 'e1', '101', ${id}, 'issues', 'opened', ${inbox}, 0, 0, ${at}, ${at})`;
}
const total = line => line.reduce((sum, value) => sum + (value ?? 0), 0);

test('CPU is the use between two readings, assistants share one row, and stopped projects are named', async t => {
  const { metrics, run, clock } = await fixture(t);
  await metrics.sample();
  const first = (await metrics.view('6h')).current;
  assert.equal(first.hosts[0].cpu_percent, null); assert.equal(first.containers[0].cpu_cores, null);
  await run(1);
  const { current, series, at } = await metrics.view('6h');
  assert.deepEqual(current.hosts, [{ node_id: 'local', name: 'main', cpus: 8, cpu_percent: 25, memory_used_bytes: 16 * GIB, memory_total_bytes: 64 * GIB, load: [1.5, 1, .5] }]);
  const row = key => current.containers.find(item => item.key === key);
  assert.deepEqual(row('container/local/project/101'), { key: 'container/local/project/101', node_id: 'local', kind: 'project', repository_id: '101', count: 1, cpu_cores: .5, cpu_limit: 4,
    name: 'org/alpha', memory_bytes: GIB, memory_limit_bytes: 8 * GIB, pids: 3 });
  assert.equal(row('container/local/assistant').count, 2); assert.equal(row('container/local/assistant').cpu_cores, .3); assert.equal(row('container/local/assistant').memory_bytes, 2 * GIB);
  // The whole memory of the host is how Docker reports a container without a limit.
  assert.equal(row('container/local/service/postgres').memory_limit_bytes, null);
  assert.deepEqual(current.idle_projects, ['org/beta']);
  assert.equal(at.length, 72); assert.equal(series['host/local/cpu_percent'].average.at(-1), 25); assert.equal(series['host/local/cpu_percent'].average.at(-2), null);
  assert.equal(at.at(-1), clock.now - MINUTE);
});

test('a restarted container starts over instead of reporting a negative or a huge use', async t => {
  const { metrics, manager, run } = await fixture(t);
  await run(2);
  manager.state.containers = [{ ...boxes[0], cpu_ns: 5e6 }];
  await run(1);
  assert.equal((await metrics.view('6h')).current.containers[0].cpu_cores, null);
});

test('queues report how many wait and how long the oldest has waited, a retried task since it queued again', async t => {
  const { sql, metrics, clock } = await fixture(t);
  await sql`INSERT INTO channel_inbox(id, connector_id, event_id, dedup_key, payload, state, created_at) VALUES ('m1', 'c', 'e1', 'k1', '{}', 'queued', ${start - 3 * MINUTE}), ('m2', 'c', 'e2', 'k2', '{}', 'submitted', ${start - 60 * MINUTE})`;
  await task(sql, 'waits', 'queued', start - 90 * MINUTE); await task(sql, 'runs', 'running', start - 200 * MINUTE);
  await sql`INSERT INTO task_history(task_id, type, data, created_at) VALUES ('waits', 'queue_entered', '{}', ${iso(start - 120 * MINUTE)}), ('waits', 'queue_entered', '{}', ${iso(start - 10 * MINUTE)})`;
  await metrics.sample();
  const { queues, running_tasks } = (await metrics.view('24h')).current;
  assert.deepEqual(queues.channel_inbox, { length: 1, oldest_age_ms: 3 * MINUTE, alert_length: null, alert_age_ms: null });
  assert.deepEqual(queues.tasks, { length: 1, oldest_age_ms: 10 * MINUTE, alert_length: null, alert_age_ms: null });
  assert.equal(running_tasks, 1); assert.equal(clock.now, start);
});

test('every arrival and every finish is counted once, across periods and a restart', async t => {
  const { store, sql, manager, metrics, clock, run } = await fixture(t);
  await delivery(sql, 'before', start - MINUTE, 'completed');
  await metrics.sample();
  await delivery(sql, 'd1', start + MINUTE, 'completed'); await delivery(sql, 'd2', start + 2 * MINUTE, 'pending'); await delivery(sql, 'archived', start + 3 * MINUTE);
  await sql`INSERT INTO channel_inbox(id, connector_id, event_id, dedup_key, payload, state, created_at) VALUES ('m1', 'c', 'e1', 'k1', '{}', 'submitted', ${start + MINUTE})`;
  await task(sql, 'done', 'succeeded', start + 2 * MINUTE); await task(sql, 'broken', 'failed', start + 2 * MINUTE); await task(sql, 'replaced', 'superseded', start + 2 * MINUTE);
  await sql`UPDATE tasks SET runtime_ms = 90000 WHERE id = 'done'`;
  await run(6);
  const seen = async (target = metrics) => { const { counts } = await target.view('6h'); return Object.fromEntries(Object.entries(counts).map(([key, line]) => [key, total(line)])); };
  assert.deepEqual(await seen(), { webhook_received: 3, webhook_queued: 2, webhook_completed: 1, channel_received: 1, tasks_created: 3, tasks_succeeded: 1, tasks_failed: 1, tasks_cancelled: 1, tasks_succeeded_runtime_ms: 90000 });
  // What arrives while the service is down belongs to the first period after it.
  await metrics.stop();
  await delivery(sql, 'd3', clock.now + MINUTE, 'failed');
  clock.now += 10 * MINUTE;
  const restarted = new ResourceMetrics({ store, manager, now: () => clock.now });
  await run(6, restarted);
  const after = await seen(restarted);
  assert.equal(after.webhook_received, 4); assert.equal(after.webhook_queued, 3); assert.equal(after.webhook_failed, 1); assert.equal(after.tasks_succeeded, 1);
});

test('stored periods keep the average and the peak, longer ranges merge them, and old ones are removed', async t => {
  const { sql, metrics, clock, manager, run } = await fixture(t);
  await sql`INSERT INTO resource_samples(at, data) VALUES (${iso(start - RESOURCE_RETENTION_MS - MINUTE)}, '{"series":{},"counts":{}}')`;
  manager.state.containers = [{ ...boxes[0], memory_bytes: GIB }]; await metrics.sample();
  manager.state.containers = [{ ...boxes[0], memory_bytes: 3 * GIB }]; await run(1);
  clock.now += 4 * MINUTE; manager.state.containers = [{ ...boxes[0], memory_bytes: 8 * GIB }]; await metrics.sample();
  const key = 'container/local/project/101/memory_bytes', day = (await metrics.view('24h')).series[key], week = (await metrics.view('7d')).series[key];
  assert.deepEqual(day.average.slice(-2), [2 * GIB, 8 * GIB]); assert.deepEqual(day.peak.slice(-2), [3 * GIB, 8 * GIB]);
  assert.equal(week.average.length, 336); assert.equal(week.average.at(-1), 5 * GIB); assert.equal(week.peak.at(-1), 8 * GIB);
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM resource_samples`; assert.equal(n, 1);
});

test('an unreachable manager keeps the last host and container reading, dated, while the queues go on', async t => {
  const { metrics, manager, clock, run } = await fixture(t);
  manager.state.failure = new Error('connect ECONNREFUSED'); await run(1);
  const never = (await metrics.view('24h')).current; assert.deepEqual(never.hosts, []); assert.equal(never.containers, null); assert.equal(never.manager_read_at, null);
  manager.state.failure = null; await run(2); const read = iso(clock.now);
  manager.state.failure = new Error('connect ECONNREFUSED'); await run(6);
  const { current, series } = await metrics.view('24h');
  assert.equal(current.manager_error, 'manager_unavailable'); assert.equal(current.manager_read_at, read); assert.equal(current.sampled_at, iso(clock.now));
  assert.equal(current.hosts[0].cpu_percent, 25); assert.equal(current.containers.length, 3); assert.equal(current.queues.tasks.length, 0);
  // Only what was read is drawn: the last values are not repeated as if they were new.
  assert.equal(series['host/local/cpu_percent'].average.at(-1), null); assert.equal(series['queue/tasks/length'].average.at(-1), 0);
});

test('a task carries the time it reached its final state and loses it when it is retried', async t => {
  const { sql } = await fixture(t), finished = async () => (await sql`SELECT finished_at, updated_at FROM tasks WHERE id = 't'`)[0];
  await task(sql, 't', 'running', start); assert.equal((await finished()).finished_at, null);
  const before = Date.now() - 1000;
  await sql`UPDATE tasks SET status = 'failed' WHERE id = 't'`;
  const failed = (await finished()).finished_at; assert.ok(failed.getTime() >= before);
  await sql`UPDATE tasks SET updated_at = now() + interval '1 hour', status = 'failed' WHERE id = 't'`; assert.deepEqual((await finished()).finished_at, failed);
  await sql`UPDATE tasks SET status = 'queued' WHERE id = 't'`; assert.equal((await finished()).finished_at, null);
  await task(sql, 'imported', 'completed', start); assert.equal((await sql`SELECT finished_at FROM tasks WHERE id = 'imported'`)[0].finished_at.getTime(), start);
});

test('only a super administrator reads the monitoring data, for a known range', async t => {
  const h = await harness(t); assert.equal((await h.client()('/api/storage/metrics')).status, 401);
  const { admin } = await setup(h);
  const view = await admin('/api/storage/metrics?range=7d');
  assert.equal(view.status, 200); assert.equal(view.value.range, '7d'); assert.equal(view.value.current, null); assert.equal(view.value.at.length, 336);
  assert.equal((await admin('/api/storage/metrics')).value.range, '24h');
  assert.equal((await admin('/api/storage/metrics?range=toString')).value.error, 'resource_range_invalid');
  assert.equal((await admin('/api/storage/metrics', 'POST', {})).status, 405);
  const report = new StorageReport(h.store, undefined, {}, undefined, undefined, undefined, undefined, undefined, new ResourceMetrics({ store: h.store }));
  await assert.rejects(report.api({ id: 'p', role: 'project_admin', repositories: ['101'] }, 'GET', '/api/storage/metrics'), { status: 403 });
});
