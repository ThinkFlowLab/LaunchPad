import test from 'node:test';
import assert from 'node:assert/strict';
import { StallMonitor } from '../../../../dist/core/stalls.js';
import { SlowStatements, sqlFingerprint } from '../../../../dist/storage/sql-telemetry.js';
import { isLongRunningStreamRequest } from '../../../../dist/server.js';

test('a blocked event loop is logged with the requests in flight, and a slow request with its path only', async t => {
  const lines = [], monitor = new StallMonitor({ stallMs: 500, slowMs: 1000, log: line => lines.push(line) });
  monitor.start(100); t.after(() => monitor.stop());
  const done = monitor.request('GET', '/api/tasks/abc/logs?token=secret-value');
  // Synchronous work, like a heavy query: nothing else runs until it returns.
  for (const end = Date.now() + 1200; Date.now() < end;);
  await new Promise(resolve => setTimeout(resolve, 300));
  done(); done();
  const stall = lines.find(line => line.startsWith('[stall]'));
  assert.ok(stall, lines.join('\n'));
  assert.match(stall, /event loop blocked ~1\.\d s; requests finished while blocked: none; requests in flight: GET \/api\/tasks\/abc\/logs \(1\.\d s\)/);
  assert.deepEqual(lines.filter(line => line.startsWith('[slow]')).length, 1, 'a request is reported once');
  assert.match(lines.find(line => line.startsWith('[slow]')), /^\[slow\] GET \/api\/tasks\/abc\/logs \d+ ms$/);
  assert.ok(!lines.join('\n').includes('secret-value'), 'query strings are never logged');
});

test('a block with no request in flight says so, and ordinary timer jitter is not reported', async t => {
  const lines = [], monitor = new StallMonitor({ stallMs: 500, log: line => lines.push(line) });
  monitor.start(100); t.after(() => monitor.stop());
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(lines, []);
  for (const end = Date.now() + 800; Date.now() < end;);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.match(lines.join('\n'), /requests in flight: none$/m);
});

test('a request whose own handler blocked the loop is named as finished while blocked', async t => {
  // Production: GET /api/events held the thread 104 s and finished just before the timer ran, so the stall line showed
  // only the requests that were waiting behind it.
  const lines = [], monitor = new StallMonitor({ stallMs: 500, log: line => lines.push(line) });
  monitor.start(100); t.after(() => monitor.stop());
  await new Promise(resolve => setTimeout(resolve, 150));
  const done = monitor.request('GET', '/api/events?limit=50');
  for (const end = Date.now() + 900; Date.now() < end;);
  done();
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.match(lines.join('\n'), /requests finished while blocked: GET \/api\/events \(0\.9 s\); requests in flight: none/);
});

test('sqlFingerprint normalizes literals, comments and placeholder lists without leaking parameter or literal values', () => {
  const raw = `SELECT /* 'secret-in-comment' */ id, status
    FROM tasks -- sk-secret-line-comment
    WHERE summary = 'it''s -- secret-literal' AND unique_key = "quoted-secret"
      AND payload = X'deadbeef' AND attempt > 42 AND id IN (?, ?, ?, ?, ?)`;
  const fingerprint = sqlFingerprint(raw);
  assert.equal(fingerprint, 'SELECT id, status FROM tasks WHERE summary = ? AND unique_key = ? AND payload = ? AND attempt > ? AND id IN (?,?...)');
  for (const leaked of ['secret-in-comment', 'sk-secret-line-comment', 'secret-literal', 'quoted-secret', 'deadbeef', '42']) {
    assert.ok(!fingerprint.includes(leaked), `${leaked} leaked in ${fingerprint}`);
  }
});

test('PostgreSQL telemetry logs sent statements without their literal or bound values', () => {
  const lines = [], slow = new SlowStatements({ thresholdMs: 100, logMs: 100, log: line => lines.push(line) });
  slow.observe({ query: 'SELECT $1', complete: 1000 });
  slow.observe({ query: 'SELECT $1', sent: 1000, complete: 1005 });
  slow.observe({ query: "SELECT $1, $note$inline-secret$note$, E'escaped\\'secret'", sent: 2000, complete: 2140, command: 'SELECT' });
  assert.deepEqual(lines, ['[slow-sql] 140 ms SELECT SELECT ?,?...']);
});

test('StallMonitor aggregates per-hour stall count, blocked seconds, max/p95, slow requests and prunes beyond 24h', () => {
  const hour0 = Date.parse('2026-12-01T00:00:00.000Z');
  const hourMs = 3_600_000;
  let t = hour0;
  const m2 = new StallMonitor({ stallMs: 2000, slowMs: 5000, windowHours: 24, now: () => t, log: () => {} });
  // Calling check() before start() initializes lastTick instead of recording a Unix-epoch stall.
  m2.check(hour0);
  assert.equal(m2.summary(hour0).totals.stall_count, 0);
  const pushStall = (atHourIndex, lateMs) => {
    t = hour0 + atHourIndex * hourMs + 10_000;
    m2.start(1000);
    m2.stop();
    t += 1000 + lateMs;
    m2.check();
  };
  pushStall(0, 3000);
  pushStall(1, 2500);
  pushStall(1, 4000);
  pushStall(1, 10_000);
  t = hour0 + 1 * hourMs + 50_000;
  const doneReq = m2.request('GET', '/api/costs?secret=abc');
  t += 6000;
  doneReq();

  // At hour 24, the rolling 24h window spans hours 1..24, so hour 0 is evicted.
  const atHour24 = m2.summary(hour0 + 24 * hourMs + 5000);
  assert.equal(atHour24.window_hours, 24);
  assert.equal(atHour24.hours.length, 1, 'hour 0 is evicted once current hour is 24 (rolling 24h covers hours 1..24)');
  assert.equal(atHour24.hours[0].hour, new Date(hour0 + hourMs).toISOString());
  assert.equal(atHour24.hours[0].stall_count, 3);
  assert.equal(atHour24.hours[0].blocked_ms, 16_500);
  assert.equal(atHour24.hours[0].blocked_seconds, 16.5);
  assert.equal(atHour24.hours[0].max_ms, 10_000);
  assert.equal(atHour24.hours[0].p95_ms, 10_000);
  assert.equal(atHour24.hours[0].slow_request_count, 1);
  assert.equal(atHour24.totals.stall_count, 3);
  assert.equal(atHour24.totals.blocked_seconds, 16.5);
  assert.equal(atHour24.totals.slow_request_count, 1);
});

test('PostgreSQL telemetry ranks slow queries and evicts old hours', () => {
  const hour0 = Date.parse('2026-12-01T00:00:00.000Z'), hourMs = 3_600_000;
  let wall = hour0 + 1000;
  const slow = new SlowStatements({ thresholdMs: 100, wallClock: () => wall, log: () => {} });
  slow.observe({ query: "SELECT value FROM settings WHERE key=$1 AND value<>'old-secret'", sent: 0, complete: 180, command: 'SELECT' });
  wall = hour0 + 2 * hourMs + 500;
  slow.observe({ query: 'SELECT value FROM settings WHERE key=$1', sent: 0, complete: 150, command: 'SELECT' });
  slow.observe({ query: 'SELECT value FROM settings WHERE key=$1', sent: 0, complete: 300, command: 'SELECT' });
  slow.observe({ query: 'SELECT sum(cost) FROM model_requests WHERE repository_id=$1', sent: 0, complete: 600, command: 'SELECT' });

  const summary = slow.summary(hour0 + 24 * hourMs + 1000);
  assert.equal(summary.hours.length, 1);
  assert.equal(summary.hours[0].hour, new Date(hour0 + 2 * hourMs).toISOString());
  assert.deepEqual([summary.totals.count, summary.totals.total_ms, summary.totals.max_ms], [3, 1050, 600]);
  assert.deepEqual(summary.top_statements.map(row => [row.command, row.count, row.total_ms]), [['SELECT', 1, 600], ['SELECT', 2, 450]]);
  assert.doesNotMatch(JSON.stringify(summary), /old-secret/);
});

test('isLongRunningStreamRequest exempts SSE, management /events?stream=1 long-poll, cluster poll, and model-proxy without exempting normal APIs', () => {
  assert.equal(isLongRunningStreamRequest('GET', '/api/agent/v1/events/stream'), true);
  assert.equal(isLongRunningStreamRequest('GET', '/api/agent/v1/events/stream?after_seq=10'), true);
  assert.equal(isLongRunningStreamRequest('GET', '/api/management/conversations/0123456789abcdef/events?stream=1&after=0'), true);
  assert.equal(isLongRunningStreamRequest('GET', '/api/management/conversations/abcdef0123456789/events?after=5&stream=1'), true);
  // Non-streaming history queries and mutations on /events remain monitored so real slow queries are caught.
  assert.equal(isLongRunningStreamRequest('GET', '/api/management/conversations/0123456789abcdef/events?after=0'), false);
  assert.equal(isLongRunningStreamRequest('GET', '/api/management/conversations/0123456789abcdef/events?before=10&limit=50'), false);
  assert.equal(isLongRunningStreamRequest('GET', '/api/management/conversations/0123456789abcdef/events?stream=0'), false);
  assert.equal(isLongRunningStreamRequest('POST', '/api/management/conversations/0123456789abcdef/events?stream=1'), false);
  assert.equal(isLongRunningStreamRequest('GET', '/cluster/nodes/poll?resume=1'), true);
  assert.equal(isLongRunningStreamRequest('POST', '/cluster/nodes/poll'), false);
  assert.equal(isLongRunningStreamRequest('POST', '/cluster/nodes/model-proxy?path=/v1/messages'), true);
  assert.equal(isLongRunningStreamRequest('GET', '/api/storage'), false);
  assert.equal(isLongRunningStreamRequest('POST', '/hooks/github/a/b'), false);
});
