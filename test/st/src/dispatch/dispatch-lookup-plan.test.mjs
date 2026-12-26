import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { openStore, pgPlan, pgStatements, seed } from '../../../fixtures/store.mjs';
import { copyAll } from '../../../fixtures/identity-copies.mjs';
import { queries } from '../../../../dist/app/queries.js';
import { ingest } from '../../../../dist/app/webhook.js';
import { pruneProcessedDeliveries } from '../../../../dist/app/webhook-processor.js';
import { pruneDispatchThreads } from '../../../../dist/dispatch/store.js';
import { pruneDecidedDispatchEvents, pruneLegacySubscriptionCheckThreads } from '../../../../dist/dispatch/retention.js';
import { DispatchBacklogMonitor } from '../../../../dist/dispatch/backlog.js';
import { dispatchList } from '../../../../dist/dispatch/view.js';

// #1350: a busy repository's decided history must not be read to find a waiting thread head.
test('dispatch thread lookup uses the PostgreSQL active head index', async t => {
  const { claimDispatchEvent } = await import('../../../../dist/dispatch/repo.js');
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const sql = store.pg.sql, at = '2026-11-24T00:00:00.000Z';
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,summary,facts,options,state,thread_key,created_at)
    SELECT 'old'||n,'r1','old'||n,'issue.updated','github','','{}','[]','decided','r1:issue:'||(n%50),${at} FROM generate_series(1,2000) n`;
  await seed(store, `INSERT INTO dispatch_events (id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,created_at)
    VALUES ('other','r2','other','issue.updated','github','issue',7,'','{}','[]','pending','r2:issue:7',?),
           ('issue','r1','issue','issue.updated','github','issue',7,'','{}','[]','pending','r1:issue:7',?),
           ('pr','r1','pr','pull_request.updated','github','pr',88,'','{}','[]','pending','r1:issue:7',?)`, at, at, at);
  await seed(store, "INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,updated_at) VALUES('r1:issue:7','r1','issue',7,?),('r1:issue:3','r1','issue',3,?)", at, at);
  const { result: claim, seen } = await pgStatements(store, () => claimDispatchEvent(store));
  assert.equal(claim.id, 'other');
  assert.equal((await claimDispatchEvent(store)).id, 'issue');
  assert.equal(await claimDispatchEvent(store), undefined, 'the bot PR waits for its Issue');
  const claimLookup = seen.find(query => query.includes('p.thread_key=e.thread_key') && query.includes('FOR UPDATE SKIP LOCKED'));
  assert.ok(claimLookup, seen.join('\n'));
  const plan = await pgPlan(store, claimLookup);
  assert.match(plan, /dispatch_events_thread_head/, plan);
  assert.doesNotMatch(plan, /Seq Scan on dispatch_events/, plan);
  assert.equal(await pruneDispatchThreads(store, 'r1', '2026-11-25T00:00:00.000Z'), 1);
  assert.deepEqual(copyAll(store, 'SELECT thread_key FROM dispatch_threads').map(row => row.thread_key), ['r1:issue:7']);
});

// Production: the webhook's subscription fallback asked whether its delivery had already queued a pending dispatch event
// through dispatch_events_object (repository_id=?), reading every event of the project (26 s), and the console's event
// list read each listed delivery's events by scanning dispatch_events (7.8 s per row).
test("a delivery's dispatch events are read through dispatch_events_delivery", async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const now = new Date().toISOString();
  await seed(store, "INSERT INTO accounts(id,name,type,credentials,created_at) VALUES('acc','Account','bot_account','{}',?)", now);
  await seed(store, "INSERT INTO endpoints(id,account_id,secret) VALUES('ep','acc',?)", store.secrets.seal({ value: 'secret' }, 'endpoint:ep'));
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','fixture/project-101','10','acc')");
  await seed(store, "INSERT INTO policies(repository_id,enabled,review_enabled,review_issues,capability_ceiling) VALUES('101',1,1,1,'comment')");
  // Give the planner a project's waiting backlog and many distinct deliveries, as on the hot path.
  const pgSetup = store.pg.sql;
  await pgSetup`INSERT INTO dispatch_events
      (id,repository_id,event_key,type,source,delivery_id,summary,facts,options,thread_key,created_at)
    SELECT 'unrelated-'||n,'101','unrelated-'||n,'issue.updated','github','delivery-'||n,'','{}','[]','101:issue:1',${now}
    FROM generate_series(1,1000) n`;
  await pgSetup`ANALYZE dispatch_events`;
  const raw = Buffer.from(JSON.stringify({
    action: 'opened',
    repository: { id: 101, full_name: 'fixture/project-101', owner: { id: 10 } },
    sender: { id: 5, login: 'alice', type: 'User' },
    issue: { number: 42, title: 'Need help', body: 'Details', state: 'open', labels: [], user: { id: 5, login: 'alice', type: 'User' } },
  }));
  const signature = 'sha256=' + createHmac('sha256', 'secret').update(raw).digest('hex');
  const { result: { status, response } } = await pgStatements(store, () =>
    ingest(store, 'acc', 'ep', { 'x-github-delivery': 'delivery-1', 'x-github-event': 'issues', 'x-hub-signature-256': signature }, raw, true));
  const { result: { events }, seen: listing } = await pgStatements(store, () => queries(store, { id: 'admin', role: 'super_admin' }, new URL('http://local/api/events?limit=50')));
  assert.equal(status, 200);
  assert.deepEqual(events.map(event => [event.id, event.dispatch.map(item => item.type)]), [[response.record_id, ['issue.opened']]]);
  // The event list reads its page's dispatch events in PostgreSQL, by delivery id.
  const listed = listing.find(sql => /FROM dispatch_events\s+WHERE delivery_id=ANY\(/.test(sql));
  assert.ok(listed, listing.join('\n'));
  const listedPlan = await pgPlan(store, listed);
  assert.match(listedPlan, /dispatch_events_delivery/, listedPlan);
  assert.doesNotMatch(listedPlan, /Seq Scan on dispatch_events/, listedPlan);
});

// #301: under a 5,000-row pending backlog with stale ANALYZE statistics and hot-thread skew, claimDispatchEvent must
// execute a single MATERIALIZED active CTE + window functions scan (O(N log N), <= 1 scan of dispatch_events) instead
// of O(N^2) correlated NOT EXISTS nested-loop rescans, and hot-table retention/backlog queries must stay indexed.
test('#301 claimDispatchEvent uses a single materialized active CTE + window functions at 5k pending scale with stale stats', async t => {
  const { claimDispatchEvent } = await import('../../../../dist/dispatch/repo.js');
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const sql = store.pg.sql;

  // Verify migration 0085 autovacuum reloptions on dispatch_events and webhook_inbox.
  const relopts = Object.fromEntries((await sql`SELECT relname, reloptions FROM pg_class WHERE relname IN ('dispatch_events', 'webhook_inbox')`)
    .map(r => [String(r.relname), Array.isArray(r.reloptions) ? r.reloptions : []]));
  for (const table of ['dispatch_events', 'webhook_inbox']) {
    for (const expected of [
      'autovacuum_analyze_scale_factor=0',
      'autovacuum_analyze_threshold=500',
      'autovacuum_vacuum_scale_factor=0.02',
      'autovacuum_vacuum_threshold=500',
    ]) {
      assert.ok(relopts[table].includes(expected), `${table} missing ${expected}: ${JSON.stringify(relopts[table])}`);
    }
  }

  // Seed historical decided rows and ANALYZE so pg_statistic believes there are 0 active rows (stale stats).
  const oldAt = '2026-11-01T00:00:00.000Z';
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,summary,facts,options,state,thread_key,created_at,decided_at)
    SELECT 'hist-'||n,'r1','hist-'||n,'subscription.check','github','','{}','[]','decided','r1:event:subscription.check:h'||n,${oldAt},${oldAt}
    FROM generate_series(1, 15000) n`;
  await sql`ANALYZE dispatch_events`;

  // Now insert ~5,000 pending rows WITHOUT running ANALYZE (simulating sudden backlog spike with stale stats):
  // - 1 hot thread with a delayed head + 1,500 queued successors
  // - 2,500 delayed events across 500 threads (older seq than due core events)
  // - 1,000 due core events across 200 threads/objects
  const nowAt = '2026-12-23T00:00:00.000Z';
  const futureMs = Date.now() + 3_600_000;
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,next_run_at,created_at)
    VALUES ('hot-head','r1','hot-head','pull_request.updated','github','pr',999,'hot head','{}','[]','pending','r1:pr:999',${futureMs},${nowAt})`;
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,next_run_at,created_at)
    SELECT 'hot-'||n,'r1','hot-'||n,'pull_request.updated','github','pr',999,'hot','{}','[]','pending','r1:pr:999',0,${nowAt}
    FROM generate_series(1, 1500) n`;
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,next_run_at,created_at)
    SELECT 'delayed-'||n,'r1','delayed-'||n,'issue.updated','github',NULL,NULL,'delayed','{}','[]','pending','r1:delayed:'||(n % 500),${futureMs},${nowAt}
    FROM generate_series(1, 2500) n`;
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,next_run_at,created_at)
    SELECT 'core-'||n,'r2','core-'||n,'issue.updated','github','issue',1 + (n % 200),'core','{}','[]','pending','r2:issue:'||(1 + (n % 200)),0,${nowAt}
    FROM generate_series(1, 1000) n`;

  const started = performance.now();
  const { result: claimed, calls } = await pgStatements(store, () => claimDispatchEvent(store));
  const elapsedMs = performance.now() - started;

  assert.equal(claimed?.id, 'core-1', 'must claim the earliest due core head ahead of delayed backlog and delayed hot thread');
  const outerCalls = calls.filter(c => /WITH active AS MATERIALIZED/.test(c.statement));
  assert.equal(outerCalls.length, 1, 'single candidate query per claimDispatchEvent call');
  const [{ 'QUERY PLAN': [profile] }] = await sql.unsafe(
    'EXPLAIN (ANALYZE, FORMAT JSON) ' + outerCalls[0].statement,
    outerCalls[0].parameters,
  );
  const collectNodes = node => [node, ...(node.Plans ?? []).flatMap(collectNodes)];
  const planNodes = collectNodes(profile.Plan);
  assert.ok(planNodes.some(n => n['Node Type'] === 'WindowAgg'), 'must compute heads with WindowAgg');
  assert.ok(planNodes.some(n => n['Node Type'] === 'CTE Scan' && n['CTE Name'] === 'active'), 'must scan materialized active CTE');
  assert.ok(!planNodes.some(n => n['Node Type'] === 'Nested Loop'), `must never degrade to Nested Loop: ${JSON.stringify(planNodes.map(n => n['Node Type']))}`);
  assert.ok(!planNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'dispatch_events'), 'must use partial index, never Seq Scan on dispatch_events');
  const dispatchScans = planNodes.filter(n => n['Relation Name'] === 'dispatch_events' || n['Index Name'] === 'dispatch_events_thread_head');
  assert.ok(dispatchScans.length >= 1, 'must touch dispatch_events via partial index');
  for (const scan of dispatchScans) {
    assert.ok((scan['Actual Loops'] ?? 1) <= 1, `expected single linear pass (Actual Loops <= 1), got ${JSON.stringify(scan)}`);
  }
  assert.ok(profile['Execution Time'] < 500, `5k pending claim query too slow: ${profile['Execution Time']} ms (total claim ${elapsedMs.toFixed(1)} ms)`);

  // Verify hot-table retention and backlog probe queries all reach their dedicated indexes.
  const cutoffIso = '2026-12-01T00:00:00.000Z';
  const { seen: subPruneSeen } = await pgStatements(store, () => pruneDecidedDispatchEvents(store, 'r1', cutoffIso, { subscriptionCheck: true, limit: 10 }));
  const subPrunePlan = await pgPlan(store, subPruneSeen.find(s => s.startsWith('DELETE FROM dispatch_events')));
  assert.match(subPrunePlan, /dispatch_events_decided_sub_check/, subPrunePlan);
  assert.doesNotMatch(subPrunePlan, /Seq Scan on dispatch_events/, subPrunePlan);

  const { seen: otherPruneSeen } = await pgStatements(store, () => pruneDecidedDispatchEvents(store, 'r1', cutoffIso, { subscriptionCheck: false, limit: 10 }));
  const otherPrunePlan = await pgPlan(store, otherPruneSeen.find(s => s.startsWith('DELETE FROM dispatch_events')));
  assert.match(otherPrunePlan, /dispatch_events_decided_other/, otherPrunePlan);
  assert.doesNotMatch(otherPrunePlan, /Seq Scan on dispatch_events/, otherPrunePlan);

  const { seen: shellSeen } = await pgStatements(store, () => pruneLegacySubscriptionCheckThreads(store, 'r1', 10));
  const shellPlan = await pgPlan(store, shellSeen.find(s => s.startsWith('DELETE FROM dispatch_threads')));
  assert.match(shellPlan, /dispatch_threads_sub_check/, shellPlan);
  assert.doesNotMatch(shellPlan, /Seq Scan on dispatch_threads/, shellPlan);

  // #432: pruneDispatchThreads must stay indexed on dispatch_threads_repository + dispatch_events_thread even with
  // recent-event and open-PR guards, and must preserve threads with recent filtered/decided/failed events.
  await sql`INSERT INTO dispatch_threads(thread_key,repository_id,object_type,object_number,messages,summary,active_task_id,updated_at)
    VALUES ('r1:issue:stale-keep','r1','issue',701,'[]','stale header with fresh filtered event',NULL,${oldAt}),
           ('r1:issue:stale-drop','r1','issue',702,'[]','stale header with only old decided event',NULL,${oldAt})`;
  await sql`INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,created_at,decided_at)
    VALUES ('filt-fresh-701','r1','filt-fresh-701','issue.updated','github','issue',701,'fresh filtered','{}','[]','filtered','r1:issue:stale-keep',${nowAt},${nowAt}),
           ('dec-old-702','r1','dec-old-702','issue.updated','github','issue',702,'old decided','{}','[]','decided','r1:issue:stale-drop',${oldAt},${oldAt})`;
  const { result: prunedThreads, seen: threadPruneSeen } = await pgStatements(store, () => pruneDispatchThreads(store, 'r1', cutoffIso, 10));
  assert.equal(prunedThreads, 1, 'only stale thread without recent events is pruned');
  assert.deepEqual(
    (await sql`SELECT thread_key FROM dispatch_threads WHERE thread_key IN ('r1:issue:stale-keep','r1:issue:stale-drop') ORDER BY thread_key`).map(r => r.thread_key),
    ['r1:issue:stale-keep'],
  );
  const threadPruneSql = threadPruneSeen.find(s => s.startsWith('DELETE FROM dispatch_threads'));
  assert.ok(threadPruneSql, threadPruneSeen.join('\n'));
  const threadPrunePlan = await pgPlan(store, threadPruneSql);
  assert.match(threadPrunePlan, /dispatch_events_thread/, threadPrunePlan);
  assert.doesNotMatch(threadPrunePlan, /Seq Scan on dispatch_events/, threadPrunePlan);

  const { seen: pdSeen } = await pgStatements(store, () => pruneProcessedDeliveries(store, new Date(cutoffIso), 10));
  const pdPlan = await pgPlan(store, pdSeen.find(s => s.startsWith('DELETE FROM processed_deliveries')));
  assert.match(pdPlan, /processed_deliveries_created/, pdPlan);
  assert.doesNotMatch(pdPlan, /Seq Scan on processed_deliveries/, pdPlan);
  assert.doesNotMatch(pdPlan, /Seq Scan on webhook_inbox/, pdPlan);

  const monitor = new DispatchBacklogMonitor(store, { log: () => {} });
  const { seen: backlogSeen } = await pgStatements(store, () => monitor.check(Date.parse('2026-12-23T00:01:00.000Z')));
  const backlogPlan = await pgPlan(store, backlogSeen.find(s => /min\(created_at\) FILTER/.test(s)));
  assert.match(backlogPlan, /dispatch_events_thread_head/, backlogPlan);
  assert.doesNotMatch(backlogPlan, /Seq Scan on dispatch_events/, backlogPlan);

  // Verify repository-scoped dispatchList queue_summary also hits dispatch_events_thread_head without Seq Scan (#307).
  const { result: listRes, seen: listSeen } = await pgStatements(store, () => dispatchList(store, 'r1', new URLSearchParams('limit=20')));
  assert.equal(listRes.queue_summary.pending_count, 4001);
  assert.equal(listRes.queue_summary.dispatching_count, 0);
  assert.equal(listRes.queue_summary.oldest_pending_at, nowAt);
  const queueSummaryStmt = listSeen.find(s => /min\(created_at\) FILTER/.test(s));
  assert.ok(queueSummaryStmt, 'dispatchList must execute queue_summary query');
  const queueSummaryPlan = await pgPlan(store, queueSummaryStmt);
  assert.match(queueSummaryPlan, /dispatch_events_thread_head/, queueSummaryPlan);
  assert.doesNotMatch(queueSummaryPlan, /Seq Scan on dispatch_events/, queueSummaryPlan);
});
