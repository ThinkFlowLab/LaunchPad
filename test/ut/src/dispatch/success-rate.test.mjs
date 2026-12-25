import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, pgPlan, pgStatements, seed } from '../../../fixtures/store.mjs';
import { managerApi } from '../../../../dist/dispatch/api.js';
import {
  DISPATCH_SUCCESS_RATE_ALERT, DISPATCH_SUCCESS_RATE_DEFINITION, DISPATCH_SUCCESS_RATE_EXCLUDED_SOURCES,
  DISPATCH_SUCCESS_RATE_EXCLUDED_TYPES, DISPATCH_SUCCESS_RATE_ONLINE_SOURCES, DISPATCH_SUCCESS_RATE_TARGET,
  DISPATCH_SUCCESS_RATE_WINDOWS, dispatchSuccessRate,
} from '../../../../dist/dispatch/success-rate.js';

// Online dispatch success rate (#42 item 6), definition `dispatch-success-rate/1`. The numbers must reconcile with a
// statement written independently of the query, follow the frozen rules of the definition, and reach their rows
// through indexes on a table of production size.

const UNTIL = '2026-12-20T00:00:00.000Z';
const HOUR = 3_600_000;
/** An ISO time `hours` from the end of the window; negative is before it. */
const at = hours => new Date(Date.parse(UNTIL) + hours * HOUR).toISOString();

async function fixture(t) {
  const store = await openStore(':memory:', Buffer.alloc(32, 7)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  for (const id of ['r1', 'r2', 'r3', 'r4']) await seed(store, `INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('${id}','o/${id}','o','a')`);
  const events = [], failures = [];
  let seq = 0;
  const event = overrides => {
    const id = `e${++seq}`;
    events.push({ id, repository_id: 'r1', event_key: `r1:${id}`, type: 'issue_comment.created', source: 'github', summary: '', facts: '{}', options: '[]',
      thread_key: `r1:${id}`, state: 'decided', decision: null, attempts: 1, error: null, lease_until: null, next_run_at: 0,
      created_at: at(-1), decided_at: at(-1), delivery_id: 'delivery-1', ...overrides });
    return id;
  };
  const failure = (event_id, attempt, hours) => failures.push({ event_id, attempt, created_at: at(hours), error: '{}', next_run_at: 0, report: 0 });
  const write = async () => {
    const sql = store.pg.sql;
    for (const [table, rows] of [['dispatch_events', events], ['dispatch_failures', failures]]) {
      for (let i = 0; i < rows.length; i += 500) await sql`INSERT INTO ${sql(table)} ${sql(rows.slice(i, i + 500))}`;
      rows.length = 0;
    }
    await sql`ANALYZE dispatch_events, dispatch_failures`;
  };
  return { store, sql: store.pg.sql, event, failure, write };
}

// The statement printed in the operations guide, with its psql variables turned into parameters.
async function runbookSheet(sql, since, until) {
  const guide = readFileSync(new URL('../../../../docs/features/deployment-and-operations.md', import.meta.url), 'utf8');
  const runbook = guide.slice(guide.indexOf('WITH online AS'), guide.indexOf('COMMIT;', guide.indexOf('WITH online AS'))).trim().replace(/;$/, '');
  assert.ok(runbook.startsWith('WITH online AS'), 'operations guide lost its runbook statement');
  const [sheet] = await sql.unsafe(runbook.replace(/:'since'/g, '$1').replace(/:'until'/g, '$2'), [since, until]);
  return sheet;
}

test('online dispatch success rate reconciles with an independent statement and follows its definition', async t => {
  const { store, sql, event, failure, write } = await fixture(t);
  // Decided inside the window: by decided_at, not by created_at; the window includes its start and excludes its end.
  event({ decided_at: at(-10) });
  event({ decided_at: at(-167) });
  event({ decided_at: at(-168) });
  event({ created_at: at(-200), decided_at: at(-5) });
  event({ decided_at: at(0) });                                   // end of the window: outside
  event({ created_at: at(-1), decided_at: at(5) });               // decided after the window
  // A decided event without decided_at (the column is nullable) belongs to the window of its creation.
  event({ state: 'decided', decided_at: null, created_at: at(-30) });
  event({ state: 'decided', decided_at: null, created_at: at(-200) });   // created before the window: outside
  // Failed attempts and then decided: a success; its failed attempts are reported, never rated.
  const recovered = event({ decided_at: at(-3), attempts: 3 });
  failure(recovered, 1, -10); failure(recovered, 2, -6);
  // A terminal failure belongs to the window of its latest failed attempt.
  const failedLate = event({ state: 'failed', attempts: 2, decided_at: null, error: '{}' });
  failure(failedLate, 1, -200); failure(failedLate, 2, -4);
  const failedEarly = event({ state: 'failed', attempts: 2, decided_at: null, error: '{}' });
  failure(failedEarly, 1, -200); failure(failedEarly, 2, -170);    // latest attempt before the window: outside
  // A failed event without a failure row (retention removed them) belongs to the window of its creation.
  event({ state: 'failed', attempts: 2, decided_at: null, error: '{}', created_at: at(-2) });
  event({ state: 'failed', attempts: 2, decided_at: null, error: '{}', created_at: at(-200) });   // created before the window: outside
  // Not outcomes of online dispatch.
  event({ state: 'filtered', decision: 'ignore', decided_at: at(-1) });
  event({ source: 'control_plane', delivery_id: null, decided_at: at(-1) });
  event({ delivery_id: null, decided_at: at(-1) });
  event({ type: 'subscription.check', decided_at: at(-1) });
  // In flight: entered dispatch, no outcome yet.
  event({ state: 'dispatching', decided_at: null, lease_until: 1 });
  const waiting = event({ state: 'pending', decided_at: null, next_run_at: 1 });
  failure(waiting, 1, -1);
  event({ state: 'pending', attempts: 0, decided_at: null });      // never dispatched
  event({ repository_id: 'r2', event_key: 'r2:other', thread_key: 'r2:other', decided_at: at(-1) });
  await write();

  const since7 = at(-168), until = at(0);
  const report = await dispatchSuccessRate(store, { window: '7d', until: UNTIL, now: Date.parse(UNTIL) + 60_000 });
  // The same numbers from statements written independently of the query.
  const [hand] = await sql`SELECT
    (SELECT count(*)::int FROM dispatch_events e WHERE e.state = 'decided' AND e.source = 'github' AND e.delivery_id IS NOT NULL AND e.type <> 'subscription.check'
      AND coalesce(e.decided_at, e.created_at) >= ${since7} AND coalesce(e.decided_at, e.created_at) < ${until}) AS numerator,
    (SELECT count(*)::int FROM dispatch_events e WHERE e.state = 'failed' AND e.source = 'github' AND e.delivery_id IS NOT NULL AND e.type <> 'subscription.check'
      AND coalesce((SELECT max(f.created_at) FROM dispatch_failures f WHERE f.event_id = e.id), e.created_at) >= ${since7}
      AND coalesce((SELECT max(f.created_at) FROM dispatch_failures f WHERE f.event_id = e.id), e.created_at) < ${until}) AS failed,
    (SELECT count(*)::int FROM dispatch_failures f JOIN dispatch_events e ON e.id = f.event_id
      WHERE f.created_at >= ${since7} AND f.created_at < ${until}) AS attempt_failures`;
  assert.equal(report.definition, DISPATCH_SUCCESS_RATE_DEFINITION);
  assert.deepEqual(report.window, { name: '7d', since: at(-168), until: UNTIL });
  assert.equal(report.generated_at, at(1 / 60));
  assert.equal(report.repositories, 4);
  assert.equal(report.numerator, 7); assert.equal(hand.numerator, 7);
  assert.equal(report.failed, 2); assert.equal(hand.failed, 2);
  assert.equal(report.failed_without_failure_record, 1);
  assert.equal(report.denominator, 9);
  assert.equal(report.success_rate, round(7 / 9));
  assert.deepEqual(report.failure_by_type, [{ type: 'issue_comment.created', count: 2 }]);
  assert.equal(report.in_flight, 2);
  assert.equal(report.attempt_failures, 4); assert.equal(hand.attempt_failures, 4);
  assert.deepEqual(report.by_repository, [
    { repository_id: 'r1', numerator: 6, denominator: 8, success_rate: round(6 / 8), in_flight: 2 },
    { repository_id: 'r2', numerator: 1, denominator: 1, success_rate: 1, in_flight: 0 },
  ]);
  assert.deepEqual(report.target, { threshold: 0.999, met: false });
  // The statement printed in the operations guide gives the same numbers.
  const sheet = await runbookSheet(sql, since7, until);
  assert.deepEqual(sheet, { numerator: report.numerator, failed: report.failed, failed_without_failure_record: report.failed_without_failure_record,
    in_flight: report.in_flight, attempt_failures: report.attempt_failures });
  // The alert is a property of the 24-hour window alone.
  assert.deepEqual(report.alert, { window: '24h', threshold: 0.995, breached: null });
  // The same window computed again gives the same numbers.
  assert.deepEqual(await dispatchSuccessRate(store, { window: '7d', until: UNTIL, now: Date.parse(UNTIL) + 60_000 }), report);

  const day = await dispatchSuccessRate(store, { window: '24h', until: UNTIL });
  assert.equal(day.numerator, 4); assert.equal(day.failed, 2); assert.equal(day.denominator, 6);
  // Rounded to six decimals; the thresholds are compared before rounding.
  assert.equal(day.success_rate, 0.666667);
  assert.deepEqual(day.alert, { window: '24h', threshold: 0.995, breached: true });
});

const round = value => Math.round(value * 1e6) / 1e6;

test('a decided event without decided_at counts by its creation time, in the endpoint and in the operations guide alike', async t => {
  const { store, sql, event, write } = await fixture(t);
  event({ state: 'decided', decided_at: null, created_at: at(-30) });    // the column is nullable: created inside the window
  event({ state: 'decided', decided_at: null, created_at: at(-200) });   // created before the window: outside
  await write();
  const report = await dispatchSuccessRate(store, { window: '7d', until: UNTIL, now: Date.parse(UNTIL) + 60_000 });
  assert.deepEqual([report.numerator, report.failed, report.denominator], [1, 0, 1]);
  const sheet = await runbookSheet(sql, at(-168), at(0));
  assert.deepEqual([sheet.numerator, sheet.failed, sheet.failed_without_failure_record], [report.numerator, report.failed, report.failed_without_failure_record]);
});

test('a window without events is unmeasured, and an unknown window or end is rejected', async t => {
  const { store, event, write } = await fixture(t);
  event({ decided_at: at(-10) });
  await write();
  const empty = await dispatchSuccessRate(store, { window: '7d', until: '2030-01-01T00:00:00.000Z' });
  assert.equal(empty.numerator, 0); assert.equal(empty.denominator, 0); assert.equal(empty.failed, 0);
  assert.equal(empty.success_rate, null, 'an empty window is unmeasured, not 0 or 1');
  assert.deepEqual(empty.target, { threshold: DISPATCH_SUCCESS_RATE_TARGET, met: null });
  assert.deepEqual(empty.alert, { window: '24h', threshold: DISPATCH_SUCCESS_RATE_ALERT, breached: null });
  assert.deepEqual((await dispatchSuccessRate(store, { window: '24h', until: '2030-01-01T00:00:00.000Z' })).alert,
    { window: '24h', threshold: DISPATCH_SUCCESS_RATE_ALERT, breached: null });
  for (const window of ['30d', 'toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    await assert.rejects(dispatchSuccessRate(store, { window }), error => error.status === 400 && error.code === 'invalid_window', window);
  }
  await assert.rejects(dispatchSuccessRate(store, { until: 'yesterday' }), error => error.status === 400 && error.code === 'invalid_until');
});

test('the target is evaluated on the exact ratio, so that one failure in a thousand meets it and one more does not', async t => {
  const { store, event, write } = await fixture(t);
  for (let i = 0; i < 1000; i++) event({ id: `ok-${i}`, event_key: `r1:ok-${i}`, thread_key: `r1:ok-${i}`, decided_at: at(-1) });
  event({ state: 'failed', attempts: 1, decided_at: null, created_at: at(-1) });
  await write();
  const report = await dispatchSuccessRate(store, { window: '7d', until: UNTIL });
  assert.equal(report.denominator, 1001); assert.equal(report.success_rate, 0.999001);
  assert.deepEqual(report.target, { threshold: 0.999, met: true });
  // One more failure: 1000 of 1002 is below the target.
  event({ state: 'failed', attempts: 1, decided_at: null, created_at: at(-1) });
  await write();
  const worse = await dispatchSuccessRate(store, { window: '7d', until: UNTIL });
  assert.equal(worse.denominator, 1002); assert.equal(worse.success_rate, 0.998004);
  assert.deepEqual(worse.target, { threshold: 0.999, met: false });
});

test('the definition pins the webhook producer and the event sources of every producer', () => {
  assert.equal(DISPATCH_SUCCESS_RATE_DEFINITION, 'dispatch-success-rate/1');
  assert.deepEqual(DISPATCH_SUCCESS_RATE_WINDOWS, { '24h': 86_400_000, '7d': 7 * 86_400_000 });
  assert.equal(DISPATCH_SUCCESS_RATE_TARGET, 0.999); assert.equal(DISPATCH_SUCCESS_RATE_ALERT, 0.995);
  assert.ok(!DISPATCH_SUCCESS_RATE_ONLINE_SOURCES.some(source => DISPATCH_SUCCESS_RATE_EXCLUDED_SOURCES.includes(source)));
  assert.ok(!DISPATCH_SUCCESS_RATE_EXCLUDED_SOURCES.includes('github') && DISPATCH_SUCCESS_RATE_EXCLUDED_SOURCES.includes('github_download'));
  const root = fileURLToPath(new URL('../../../../src/', import.meta.url));
  // The webhook producer gives its events the online source and the delivery id.
  const queue = readFileSync(join(root, 'review/queue.ts'), 'utf8');
  const producer = queue.slice(queue.indexOf('async function webhookEvent('));
  assert.match(producer.slice(0, producer.indexOf('\nasync function ')), /source: 'github', summary, facts: \{ event, action, actor, \.\.\.facts \}, object: \{ type: object, number \}, delivery \}/);
  // Every source literal written directly in a recordEvent call is classified as online or excluded. (The webhook
  // producer builds its events through the helper pinned above, outside the call text.)
  const sources = new Set();
  for (const name of readdirSync(root, { recursive: true }).filter(name => name.endsWith('.ts'))) {
    const text = readFileSync(join(root, name), 'utf8');
    for (const call of text.matchAll(/recordEvent\(/g)) {
      let depth = 0, end = call.index + call[0].length - 1;
      for (; end < text.length; end++) {
        if (text[end] === '(') depth++;
        else if (text[end] === ')' && --depth === 0) break;
      }
      const source = /\bsource: '([a-z_]+)'/.exec(text.slice(call.index, end + 1));
      if (source) sources.add(source[1]);
    }
  }
  const classified = [...DISPATCH_SUCCESS_RATE_ONLINE_SOURCES, ...DISPATCH_SUCCESS_RATE_EXCLUDED_SOURCES];
  for (const source of sources) assert.ok(classified.includes(source), `event source '${source}' is not classified`);
  // The excluded sources of the control plane are the ones the producers write.
  for (const source of ['control_plane', 'schedule', 'release', 'review', 'actions']) assert.ok(sources.has(source), source);
  assert.deepEqual(DISPATCH_SUCCESS_RATE_EXCLUDED_TYPES, ['subscription.check']);
  for (const name of readdirSync(root, { recursive: true }).filter(name => name.endsWith('.ts'))) {
    assert.ok(!/recordEvent\([^)]*subscription\.check|type: 'subscription\.check'/.test(readFileSync(join(root, name), 'utf8')), `${name} writes subscription.check`);
  }
});

test('the success rate reads a table of production size through indexes, never a full scan of dispatch_events', async t => {
  const { store, sql, event, failure, write } = await fixture(t);
  // 100,000 events over 180 days, written in time order as the control plane writes them.
  const total = 100_000, hours = 180 * 24;
  const failuresOf = [];
  for (let i = 0; i < total; i++) {
    const created = -hours + i * hours / total, repository_id = 'r' + (1 + i % 4), key = `${repository_id}:${i}`;
    const base = { id: `e${i}`, repository_id, event_key: key, thread_key: key, created_at: at(created), decided_at: at(created + 0.01) };
    // Give each branch a distinct backlog in the latest 1,000 events. With just a few active rows
    // the shared thread-head index can cost as little as either state-specific index.
    const recent = i >= total - 1_000;
    if (recent && repository_id === 'r1') event({ ...base, state: 'dispatching', decided_at: null, lease_until: 1 });
    else if (recent && repository_id === 'r4') event({ ...base, state: 'pending', attempts: 1, decided_at: null, next_run_at: 1 });
    else if (i % 100 === 97) {
      event({ ...base, state: 'failed', attempts: 2, decided_at: null, error: '{}' });
      failuresOf.push([`e${i}`, created]);
    } else if (i % 100 === 98) event({ ...base, state: 'filtered', decision: 'ignore' });
    else event(base);
  }
  for (const [id, created] of failuresOf) { failure(id, 1, created + 0.01); failure(id, 2, created + 0.02); }
  await write();
  const { result: report, calls } = await pgStatements(store, () => dispatchSuccessRate(store, { window: '7d', until: UNTIL }));
  const statements = calls.filter(call => /dispatch_events/.test(call.statement));
  assert.equal(statements.length, 5);
  const plans = [];
  for (const { statement, parameters } of statements) {
    // The planner's own choice, with the values of the call.
    const plan = (await sql.unsafe(`EXPLAIN (ANALYZE, BUFFERS) ${statement}`, parameters)).map(row => row['QUERY PLAN']).join('\n');
    plans.push(plan);
    for (const line of plan.split('\n')) if (/Scan (on|using)/.test(line)) t.diagnostic(line.replace(/\s+\(cost.*$/, '').trim());
    assert.ok(!/Seq Scan on dispatch_events\b/.test(plan), `full scan of dispatch_events:\n${plan}`);
  }
  assert.match(plans[0], /Index (Scan|Only Scan) using dispatch_events_decided_other|Bitmap Index Scan on dispatch_events_decided_other/);
  assert.match(plans[1], /dispatch_failures_created/);
  assert.match(plans[2], /dispatch_events_repository/);
  // Without parameter values the planner cannot judge the time range, so the indexes are read off the plans with values.
  assert.match(plans[3], /dispatch_events_expired[\s\S]*dispatch_events_due/);
  assert.match(plans[4], /dispatch_failures_created/);
  for (const [index, call] of statements.entries()) {
    const generic = await pgPlan(store, call.statement);
    assert.ok(!/Seq Scan on dispatch_events\b/.test(generic), `statement ${index} cannot reach its rows through an index`);
  }
  // The report combines both states, so check their populations independently as well.
  const active = await sql`SELECT state, count(*)::int AS n FROM dispatch_events
    WHERE state IN ('dispatching', 'pending') GROUP BY state`;
  assert.deepEqual(Object.fromEntries(active.map(row => [row.state, row.n])), { dispatching: 250, pending: 250 });
  assert.equal(report.in_flight, 500);
  assert.deepEqual(Object.fromEntries(report.by_repository.map(row => [row.repository_id, row.in_flight])),
    { r1: 250, r2: 0, r3: 0, r4: 250 });
  // The numbers of the window: about 7 of 180 days of events.
  assert.ok(report.denominator > 3_000 && report.denominator < 4_500, `denominator ${report.denominator}`);
  assert.equal(report.failed, Math.round(failuresOf.filter(([, created]) => created > -168 + 0.02).length));
  // The budget shared with Stage B is P95 <= 200 ms: one warm call, then 50 timed calls.
  await dispatchSuccessRate(store, { window: '7d', until: UNTIL });
  const samples = [];
  for (let i = 0; i < 50; i++) {
    const began = performance.now();
    await dispatchSuccessRate(store, { window: '7d', until: UNTIL });
    samples.push(performance.now() - began);
  }
  samples.sort((a, b) => a - b);
  const percentile = share => samples[Math.min(samples.length - 1, Math.ceil(share * samples.length) - 1)];
  t.diagnostic(`50 calls on 100,000 events: P50 ${percentile(0.5).toFixed(1)} ms, P95 ${percentile(0.95).toFixed(1)} ms, max ${samples.at(-1).toFixed(1)} ms`);
  assert.ok(percentile(0.95) <= 200, `P95 ${percentile(0.95).toFixed(1)} ms is over the 200 ms budget`);
  for (const plan of plans) for (const [, ms] of plan.matchAll(/Execution Time: ([\d.]+) ms/g)) t.diagnostic(`statement execution ${ms} ms`);
});

test('the endpoint is read-only and open to super administrators only', async t => {
  const { store, event, write } = await fixture(t);
  event({ decided_at: at(-1) });
  await write();
  const url = new URL('http://console/api/dispatch/success-rate?window=24h&until=' + encodeURIComponent(UNTIL));
  const { result, seen } = await pgStatements(store, () => managerApi(store, {}, { id: 'ops', role: 'super_admin', repositories: [] }, 'GET', url, {}));
  assert.equal(result.success_rate.definition, DISPATCH_SUCCESS_RATE_DEFINITION);
  assert.deepEqual([result.success_rate.window.name, result.success_rate.numerator], ['24h', 1]);
  assert.equal(result.success_rate.generated_at === result.success_rate.window.until, false, 'generated_at is the time of the call, not the end of the window');
  assert.ok(seen.every(statement => !/^\s*(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|GRANT)\b/i.test(statement)), 'the endpoint wrote to the database');
  const member = { id: 'dev', role: 'member', repositories: ['r1'] };
  await assert.rejects(managerApi(store, {}, member, 'GET', url, {}), error => error.status === 403 && error.code === 'super_admin_required');
  await assert.rejects(managerApi(store, {}, { id: 'ops', role: 'super_admin', repositories: [] }, 'POST', url, {}), error => error.status === 405);
  // Names inherited from Object.prototype are unknown windows too: 400, never a 500.
  for (const window of ['30d', 'toString', 'constructor', '__proto__', 'hasOwnProperty']) {
    await assert.rejects(managerApi(store, {}, { id: 'ops', role: 'super_admin', repositories: [] }, 'GET',
      new URL('http://console/api/dispatch/success-rate?window=' + window), {}),
      error => error.status === 400 && error.code === 'invalid_window', `window=${window}`);
  }
});
