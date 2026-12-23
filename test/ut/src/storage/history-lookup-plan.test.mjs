import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../../../dist/storage/database.js';
import { openStore, pgPlan, pgStatements, seed } from '../../../fixtures/store.mjs';
import { latestRoleCandidate } from '../../../../dist/roles/schedule.js';
import { runEvents, scopeUsage, toolReceipts } from '../../../../dist/roles/role-run.js';
import { queries } from '../../../../dist/app/queries.js';
import { projectActivity } from '../../../../dist/app/project-activity.js';
import { deliveryViews } from '../../../../dist/review/delivery.js';
import { pruneRejectedArchive, rejectedArchiveState, rejectedAudit } from '../../../../dist/app/delivery-audit.js';
import { ProjectService } from '../../../../dist/projects/service.js';
import { pruneDispatchThreads, pruneFiltered } from '../../../../dist/dispatch/store.js';
import { pruneDecidedDispatchEvents, pruneLegacySubscriptionCheckThreads } from '../../../../dist/dispatch/retention.js';
import { DispatchBacklogMonitor } from '../../../../dist/dispatch/backlog.js';
import { dispatchList } from '../../../../dist/dispatch/view.js';
import { pruneProcessedDeliveries } from '../../../../dist/app/webhook-processor.js';
import { botPrWakeRevisionFacts } from '../../../../dist/review/bot-pr-wake.js';
import { revisionFacts } from '../../../../dist/review/queue.js';
import { roleBoard, roleCapacity } from '../../../../dist/roles/board.js';
import { listBoardPrs, boardPrDetail } from '../../../../dist/board/prs.js';
import { listBoardIssues, boardIssueDetail } from '../../../../dist/board/issues.js';
import { queryRepoWorkbench, queryRepoWorkbenchStatus, queryGlobalWorkbench } from '../../../../dist/board/workbench.js';
import { beginRun, endRun, traceEvent } from '../../../../dist/tasks/trace.js';
import { TaskRecords } from '../../../../dist/tasks/service.js';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { modelConnectivity } from '../../../../dist/roles/backends.js';
import { pinRepositorySkillEntries, roleSkills } from '../../../../dist/roles/skill-defaults.js';
import { ingest } from '../../../../dist/app/webhook.js';
import { settleManagementState } from '../../../../dist/management/storage.js';
import { ManagementService } from '../../../../dist/management/service.js';
import { ManagementAgent } from '../../../../dist/management/agent.js';
import { RuleService } from '../../../../dist/rules/service.js';
import { TaskCommands } from '../../../../dist/tasks/commands.js';
import { resolvePrincipalActor } from '../../../../dist/identity/authorization.js';
import { copyAll, copyGet } from '../../../fixtures/identity-copies.mjs';

// Production: latestRoleCandidate joined task_history on 'task_history:'||h.id, which cannot use the key, so every call
// scanned the whole table (65 ms at 100k rows). The engine's task guard ran it several times a second per task, and with
// ten tasks the control plane's single thread had no time left. Both reads run in PostgreSQL now.
test('role event lookups reach task_history by its key instead of scanning it', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const { result, seen } = await pgStatements(store, async () => [await latestRoleCandidate(store, 'task'), (await runEvents(store, 'run')).events.length]);
  assert.deepEqual(result, [null, 0]);
  const lookups = seen.filter(sql => /JOIN task_history h/.test(sql));
  assert.equal(lookups.length, 2, seen.join('\n'));
  for (const sql of lookups) {
    const plan = await pgPlan(store, sql);
    assert.doesNotMatch(plan, /Seq Scan on task_history/, plan);
    assert.match(plan, /Index Scan using task_history_(pkey|task) on task_history h[^\n]*\n\s+Index Cond: \(.*\bid = /, plan);
  }
  const candidate = await pgPlan(store, lookups[0]);
  assert.match(candidate, /Index Scan using role_run_events_task on role_run_events e/, candidate);
});

// Production: each checkpoint of a role run read its tool receipts by run_id, which no index covered, so the two reads
// scanned task_history (0.8 s each); the console's event list sorted every archived delivery with its payload (100 s).
test('run receipts and the console event list are read through indexes, never by sorting or scanning whole tables', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const { seen: receipts } = await pgStatements(store, () => toolReceipts(store, 'run'));
  const byRun = receipts.filter(sql => /FROM task_history WHERE run_id = \$/.test(sql));
  assert.equal(byRun.length, 2, receipts.join('\n'));
  for (const sql of byRun) assert.match(await pgPlan(store, sql), /Index Scan using task_history_run_type on task_history/, sql);
  // The console's list reads the page's ids in index order, then the whole rows of that page only, in one statement.
  const { seen } = await pgStatements(store, () => queries(store, { id: 'admin', role: 'super_admin' }, new URL('http://local/api/events?limit=50')));
  const [list] = seen.filter(sql => /FROM \(SELECT d\.id, d\.received_at FROM deliveries d/.test(sql));
  assert.ok(list, seen.join('\n'));
  const plan = await pgPlan(store, list, { bitmap: false });
  assert.match(plan, /Index (?:Only )?Scan Backward using delivery_time on deliveries/, plan);
  assert.doesNotMatch(plan, /Seq Scan on deliveries/, plan);
});

// Production: when a role run ended, recording its usage counted the runs' tool observations, usage reports and external
// usage with run_id IN (…) queries; each scanned task_history (0.86 s at 131k rows), about 4 s per ended run. Budget
// checks during a run use the same queries. The runs, their timeline and the model ledger are all in PostgreSQL.
test('role usage reads history and model requests by run through indexes', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r','o/r','o','a')");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary) VALUES('task','r','task.request','running','Fixture')");
  await seed(store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,status,context_snapshot,config_snapshot,lease_scope) VALUES('run','task','role',1,1,?,'succeeded','{}','{}','scope')", new Date().toISOString());
  const { result, seen: pg } = await pgStatements(store, () => scopeUsage(store, 'scope'));
  assert.equal(result.runs, 1);
  // The runs' ledger rows and their costs, each read by run.
  const reads = pg.filter(sql => /FROM model_requests\b/.test(sql));
  assert.equal(reads.length, 2, pg.join('\n'));
  for (const sql of reads) {
    const plan = await pgPlan(store, sql);
    assert.match(plan, /(Index Scan using|Bitmap Index Scan on) model_request_run\b/, `${sql}\n${plan}`);
    assert.doesNotMatch(plan, /Seq Scan on model_requests/, `${sql}\n${plan}`);
  }
  const history = pg.filter(sql => /FROM task_history\b/.test(sql));
  assert.ok(history.length >= 3, `history queries seen: ${history.length}`);
  for (const sql of history) {
    const plan = await pgPlan(store, sql);
    assert.doesNotMatch(plan, /Seq Scan on (task_history|task_runs)/, `${sql}\n${plan}`);
  }
});

// Production: pruning and reporting refused deliveries filtered with status<>'accepted', which cannot use the first
// column of delivery_status_time, so each refusal scanned every accepted row (30k rows: ~25-35 ms per refused
// transaction) and the state query behind GET /api/events scanned the table again (~8 ms per event list read). The
// bounds here only ever touch refused rows, so every one of the four statements must reach the index by status.
test('refused archive pruning and its counters read deliveries by status and time, never by scanning it', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const now = Date.parse('2026-11-11T12:00:00Z');
  await store.pg.sql`INSERT INTO deliveries ${store.pg.sql(Array.from({ length: rejectedAudit.maxRows }, (_, i) => ({ id: `r${i}`, delivery_id: `d${i}`,
    event: 'push', route: '/', status: 'invalid_signature', duplicate: 0, received_at: new Date(now - i * 60_000), http_status: 401, request_headers: '{}',
    payload: Buffer.from('{}'), body_complete: 1, response: '' })))}`;
  const { result: state, seen } = await pgStatements(store, async () => { await pruneRejectedArchive(store, now); return rejectedArchiveState(store); });
  assert.equal(state.rows, rejectedAudit.maxRows - 1, 'the cap removal happened, so the state query saw the capped rows');
  // The SQLite copy's refresh reads the removed rows by key; the rest are the archive's own statements.
  const statements = seen.filter(sql => /(?:FROM|DELETE FROM) deliveries\b/.test(sql) && !/WHERE id = ANY\(/.test(sql));
  assert.equal(statements.length, 4, statements.join('\n'));
  for (const sql of statements) {
    assert.match(sql, /status = ANY\(/, 'every refusal query filters a closed status set');
    const plan = await pgPlan(store, sql);
    assert.doesNotMatch(plan, /Seq Scan on deliveries/, `${sql}\n${plan}`);
    assert.match(plan, /delivery_status_time/, `${sql}\n${plan}`);
  }
});

// Production: after #306 paged the event list, each of its rows still looked up the tasks its delivery created by
// source_delivery_id, which no index covered: every row scanned all tasks through their inputs, and a page of 50 blocked
// the control plane for 55 s. A page now reads its deliveries' tasks and events in one statement each, by index.
test('the tasks and events of a page of deliveries are read by their delivery ids, in one statement each', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const rows = Array.from({ length: 50 }, (_, i) => ({ id: `delivery-${i}`, event: 'issues', status: 'accepted', repository_id: null, payload: Buffer.from('{}') }));
  const { result, seen } = await pgStatements(store, () => deliveryViews(store, rows));
  assert.equal(result.size, 50);
  const tasks = seen.filter(sql => /FROM tasks WHERE source_delivery_id=ANY\(/.test(sql)), events = seen.filter(sql => /FROM dispatch_events\s+WHERE delivery_id=ANY\(/.test(sql));
  assert.deepEqual([tasks.length, events.length], [1, 1], seen.join('\n'));
  const taskPlan = await pgPlan(store, tasks[0]), eventPlan = await pgPlan(store, events[0]);
  assert.match(taskPlan, /tasks_source_delivery\b/, taskPlan);
  assert.match(eventPlan, /dispatch_events_delivery\b/, eventPlan);
});

// Production: task_logs had no index on task_id, so every read of one task's logs scanned the whole table (1.04M rows,
// ~0.35 s each). A running task does it on each phase start, snapshot and fault it logs, the task list does it per row
// for the fault detail, and the log pages per page: about a tenth of the control plane's thread after v0.4.0 started.
test("one task's logs are read through its task index, never by scanning task_logs", async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo','o/r','o','a')");
  await seed(store, "INSERT INTO policies(repository_id) VALUES('repo')");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,error_code) VALUES('task','repo','review','failed','s','model_unavailable')");
  const admin = { id: 'admin', role: 'super_admin' };
  const { seen } = await pgStatements(store, async () => {
    for (const path of ['/api/tasks?limit=50', '/api/tasks/task', '/api/tasks/task/logs', '/api/tasks/task/logs?before=9', '/api/tasks/task/logs?after=1'])
      await queries(store, admin, new URL('http://local' + path));
    await new ProjectService(store, { call: async () => { throw new Error('manager_unavailable'); } }).detail('repo').catch(() => {});
  });
  const byTask = seen.filter(sql => /FROM task_logs\b/.test(sql) && /\btask_id\s*=/.test(sql));
  assert.ok(byTask.some(sql => /'fault'/.test(sql)), 'the task list and detail read the fault detail by task');
  assert.ok(byTask.some(sql => /ORDER BY seq (ASC|DESC) LIMIT/.test(sql)), 'the log page reads by task');
  for (const sql of byTask) {
    const plan = await pgPlan(store, sql);
    assert.match(plan, /(Index Scan( Backward)?|Bitmap Index Scan) (using|on) task_logs_(task|run)\b/, `${sql}\n${plan}`);
    assert.doesNotMatch(plan, /Seq Scan on task_logs/, `${sql}\n${plan}`);
  }
});

// Production (#1527): a computer's recent commands walked task_logs newest first until 500 logs of the project turned
// up. A quiet project has hardly any of the newest logs, so for one with 123 tasks the walk read the whole table (3.4M
// rows) and blocked the control plane for 130 s. In PostgreSQL each log row carries its project, and the newest 500 of
// any project are read backwards through task_logs_repository (repository_id, seq), however many logs others wrote since.
test('recent commands read the newest logs of the project through its index, for a quiet project as for a busy one', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  const repos = { busy: 900, quiet: 30, other: 20 };
  for (const repo of Object.keys(repos)) {
    await seed(store, 'INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES(?,?,?,?)', repo, 'o/' + repo, 'o', 'a');
    await seed(store, 'INSERT INTO policies(repository_id) VALUES(?)', repo);
  }
  const sql = store.pg.sql;
  await sql`INSERT INTO tasks (id, repository_id, kind, status, summary, object_number)
    SELECT v.repo || '-' || i, v.repo, 'review.pr', 'succeeded', 's', i FROM (VALUES ('busy', 900), ('quiet', 30), ('other', 20)) AS v(repo, n), generate_series(0, v.n - 1) AS i`;
  // Every third log is a command; the others are events the page skips. Oldest the quiet project's, then more of another
  // project's logs than any walk would read, then the busy project's.
  const logs = (repo, from, count) => sql`INSERT INTO task_logs (id, task_id, repository_id, content)
    SELECT ${repo} || '-log-' || g, ${repo} || '-' || (g % ${repos[repo]}::int), ${repo},
      CASE WHEN g % 3 = 0 THEN json_build_object('type', 'command', 'command', ${repo} || ' ' || g, 'exit_code', 0)::text ELSE '{"type":"phase","phase":"run"}' END
    FROM generate_series(${from}::int, ${from + count - 1}::int) AS g`;
  await logs('quiet', 0, 700); await logs('other', 0, 30_000); await logs('busy', 0, 1200);
  await sql`ANALYZE task_logs`;
  const service = new ProjectService(store, { call: async () => null });
  for (const repo of ['busy', 'quiet']) {
    const expected = (await sql`SELECT content FROM task_logs WHERE repository_id = ${repo} ORDER BY seq DESC LIMIT 500`).map(row => JSON.parse(row.content));
    const { result: detail, seen } = await pgStatements(store, () => service.detail(repo));
    const [recent] = seen.filter(statement => /FROM task_logs l\s+JOIN tasks t/.test(statement));
    assert.ok(recent, seen.join('\n'));
    const plan = await pgPlan(store, recent);
    assert.match(plan, /Index Scan Backward using task_logs_repository on task_logs l/, `${repo}\n${plan}`);
    assert.doesNotMatch(plan, /Seq Scan|Sort/, `${repo}\n${plan}`);
    const commands = expected.filter(entry => entry.type === 'command').slice(0, 30);
    assert.deepEqual(detail.commands.map(entry => entry.command), commands.map(entry => entry.command), repo);
    assert.equal(detail.commands.length, 30, repo);
  }
});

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

// Production (#1398): the storage refresh (every five minutes) and the hourly sweep read each unfinished task's role
// checkouts with task_id=? AND type='role_candidate', which no index covered, so every history row of the task was read:
// 0.1-8 s per task, 66 s for one refresh. In PostgreSQL the timeline's (task_id, type, id) index reaches a task's
// candidates without its other rows.
test('role checkouts of unfinished tasks are read through the timeline index, never by walking a task history', async t => {
  const { unfinishedTaskWorkspaces } = await import('../../../../dist/projects/workspace-cleanup.js');
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const now = new Date().toISOString(), ws = 'a'.repeat(48);
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('101','o/r','o','a')");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,input,created_at,updated_at,workspace_id) VALUES('task','101','task.request','running','','{}',?,?,?)", now, now, ws);
  await seed(store, "INSERT INTO task_workspaces(repository_id,workspace_id,task_id,kind,created_at) VALUES('101',?,'task','task',?)", ws, now);
  const candidate = runId => seed(store, "INSERT INTO task_history(task_id,type,data,created_at,run_id) VALUES('task','role_candidate',?,?,?)", JSON.stringify({ role: 'developer', workspace_id: ws }), now, runId);
  await candidate('run-1'); await candidate(null); await candidate('run-2');
  const { result, seen } = await pgStatements(store, () => unfinishedTaskWorkspaces(store, '101'));
  assert.deepEqual(result.map(row => row.task_id), ['task']);
  const reads = [...new Set(seen.filter(sql => /\bFROM task_history\b/.test(sql)))];
  assert.ok(reads.length >= 1, seen.join('\n'));
  for (const sql of reads) {
    const plan = await pgPlan(store, sql);
    assert.match(plan, /Index Scan using task_history_task_type on task_history\b[^\n]*\n\s+Index Cond: \(\(task_id = ANY .*type = 'role_candidate'/, `${sql}\n${plan}`);
    assert.doesNotMatch(plan, /Seq Scan on task_history/, `${sql}\n${plan}`);
  }
});

// Hard guard: never add an index on task_history without weighing it (13.6M rows in production; building one is a long
// migration). Framework-level task_continued reads find the task's rows with run_id IS NULL through the task index,
// while delivery reads combine run_id IS NULL with run_id IN (SELECT id FROM task_runs WHERE task_id=?) through
// task_history_run_type, so both active-attempt deliveries (non-null run_id) and runless deliveries are found without
// walking child run history.
test('task_continued and delivery lookups use existing task_history indexes without adding any index on task_history', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  const historyIndexes = (await store.pg.sql`SELECT indexname FROM pg_indexes WHERE tablename = 'task_history' ORDER BY indexname`).map(r => r.indexname);
  assert.deepEqual(historyIndexes, ['task_history_pkey', 'task_history_run_type', 'task_history_task', 'task_history_task_type'], 'no new index on task_history');

  const at = i => new Date(Date.parse('2026-11-24T00:00:00Z') + i * 1000).toISOString();
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r1','o/r1','o','a')");
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,input,created_at,updated_at) VALUES('t1','r1','task.request','pr_opened','fix',2468,?,?,?)",
    JSON.stringify({ round: 2 }),
    at(0),
    at(50),
  );
  await seed(store,
    `INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,created_at)
     VALUES('wake-1','r1','r1:w1','pull_request.conflicted','github','pr',2468,'','{}','[]','decided',?),
           ('wake-2','r1','r1:w2','pull_request.checks_failed','github','pr',2468,'','{}','[]','decided',?)`,
    at(1),
    at(30),
  );
  await seed(store, "INSERT INTO task_events(task_id,event_id,relation,created_at) VALUES('t1','wake-1','wake',?),('t1','wake-2','wake',?)", at(1), at(30));

  const records = new TaskRecords(store);
  // Round 1 delivery written while attemptRun is running -> trace_history_scope stamps run_id = attemptRun.id (non-null!).
  const run1 = await beginRun(store, { id: 't1', repository_id: 'r1', attempt: 1, head_sha: null, workspace_id: null }, 'attempt', {});
  assert.ok(run1?.id);
  for (let i = 0; i < 40; i++) {
    await traceEvent(store, 't1', 'tool_observation', { i }, run1.id, 'tool');
  }
  await records.history('t1', 'delivery', { summary: 'Round 1 PR opened', pr_url: 'https://github.com/o/r1/pull/2468' });
  const r1Delivery = copyGet(store, "SELECT id, run_id FROM task_history WHERE task_id='t1' AND type='delivery' ORDER BY id DESC LIMIT 1");
  assert.equal(r1Delivery.run_id, run1.id, 'delivery written during an active attemptRun keeps non-null run_id');
  await endRun(store, run1, 'succeeded');

  // Even if an orphaned running run existed, trace_history_scope must keep task_continued at run_id IS NULL.
  const strayRun = await beginRun(store, { id: 't1', repository_id: 'r1', attempt: 2, head_sha: null, workspace_id: null }, 'attempt', {});
  await traceEvent(store, 't1', 'task_continued', { round: 2, event_id: 'wake-2' }, null, 'framework');
  const contRow = copyGet(store, "SELECT id, run_id FROM task_history WHERE task_id='t1' AND type='task_continued'");
  assert.equal(contRow.run_id, null, 'task_continued stays run_id IS NULL');
  await endRun(store, strayRun, 'succeeded');

  // Round 2 delivery written outside any running run -> run_id IS NULL.
  await records.history('t1', 'delivery', { summary: 'Round 2 checks fixed', pr_url: 'https://github.com/o/r1/pull/2468' });
  const r2Delivery = copyGet(store, "SELECT id, run_id FROM task_history WHERE task_id='t1' AND type='delivery' ORDER BY id DESC LIMIT 1");
  assert.equal(r2Delivery.run_id, null, 'delivery written outside an active run stays run_id IS NULL');

  // bot_pr_requests spanning round 1 and round 2 for revisionFacts + botPrWakeRevisionFacts.
  const contAt = copyGet(store, "SELECT created_at FROM task_history WHERE id=?", contRow.id).created_at;
  const beforeCont = new Date(Date.parse(contAt) - 5000).toISOString();
  const afterCont = new Date(Date.parse(contAt) + 5000).toISOString();
  await store.pg.sql`INSERT INTO bot_pr_requests(repository_id,number,source_type,source_id,author,author_id,author_type,url,state,task_id,created_at)
     VALUES('r1',2468,'comment','101','alice','5','User','u1','done','t1',${beforeCont}),
           ('r1',2468,'comment','102','alice','5','User','u2','done','t1',${afterCont})`;

  const { result: [rev, wake], seen } = await pgStatements(store, async () => [await revisionFacts(store, 'r1', 2468, '5'), await botPrWakeRevisionFacts(store, 'r1', 2468)]);

  assert.equal(rev.for_requests, 2);
  assert.equal(rev.for_this_author, 2);
  assert.equal(wake.for_requests, 2);
  assert.equal(wake.rounds.length, 2);
  assert.equal(wake.rounds[0].summary, 'Round 1 PR opened', 'non-null run_id delivery is found for round 1');
  assert.equal(wake.rounds[1].summary, 'Round 2 checks fixed', 'run_id IS NULL delivery is found for round 2');

  const historyReads = seen.filter(sql => /\bFROM task_history\b/.test(sql));
  assert.ok(historyReads.length >= 2, `expected revisionFacts + botPrWakeRevisionFacts history reads, got ${historyReads.length}`);
  for (const sql of historyReads) {
    const plan = await pgPlan(store, sql);
    assert.doesNotMatch(plan, /Seq Scan on (task_history|task_runs)/, `${sql}\n${plan}`);
    assert.match(plan, /(Index Scan( Backward)?|Index Only Scan|Bitmap Index Scan) (using|on) task_history_(task|task_type|run_type)\b/, `${sql}\n${plan}`);
  }
});

// Production: GET /api/repositories/:id/role-board took up to 10.98 s because SQLite drove the running-runs join from
// every historical task of the repository. With the partial index task_runs_running (only live rows) and CROSS JOIN,
// both roleBoard and roleCapacity drive from task_runs_running and never sort or scan tasks.
test('roleBoard and roleCapacity drive live task_runs joins from the task_runs_running partial index', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  const at = i => new Date(Date.parse('2026-11-24T00:00:00Z') + i * 1000).toISOString();
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r1','o/r1','o','a'),('r2','o/r2','o','a')");
  await seed(store, "INSERT INTO policies(repository_id,role_concurrency) VALUES('r1','{\"dev\":3}'),('r2','{}')");
  // The tasks and runs in PostgreSQL with one statement each.
  const tasks = [], runs = [];
  const task = (id, repository, status, summary, i) => tasks.push({ id, repository_id: repository, kind: 'task.request', status, summary, created_at: at(i), updated_at: at(i) });
  const run = (id, taskId, i, status, instance) => runs.push({ id, task_id: taskId, kind: 'role', attempt: 1, revision: 1, started_at: at(i), status,
    context_snapshot: '{}', config_snapshot: '{}', role: 'dev', role_instance_id: instance });
  for (let i = 0; i < 600; i++) { task(`hist-${i}`, 'r1', 'completed', 'old', i); run(`run-hist-${i}`, `hist-${i}`, i, 'succeeded', `inst-${i}`); }
  task('live-1', 'r1', 'running', 'live 1', 1000); task('live-2', 'r1', 'running', 'live 2', 1001); task('live-other', 'r2', 'running', 'other repo', 1002);
  run('run-live-2', 'live-2', 1001, 'running', 'inst-live-2'); run('run-live-1', 'live-1', 1000, 'running', 'inst-live-1');
  run('run-live-other', 'live-other', 1002, 'running', 'inst-live-other');
  const sql = store.pg.sql;
  await sql`INSERT INTO tasks ${sql(tasks)}`; await sql`INSERT INTO task_runs ${sql(runs)}`;

  const { result: [board, cap], seen: pg } = await pgStatements(store, async () => [await roleBoard(store, 'r1'), await roleCapacity(store, 'r1', 'dev', 'writer')]);

  const devRole = board.roles.find(r => r.role === 'dev');
  assert.deepEqual(devRole.running.map(r => r.run_id), ['run-live-1', 'run-live-2'], 'ordered by started_at, id');
  assert.deepEqual(cap, { limit: 3, running: 2 });

  // roleBoard lists the live runs and roleCapacity counts them, both in PostgreSQL.
  const joins = pg.filter(statement => /FROM task_runs r JOIN tasks t/.test(statement));
  assert.equal(joins.length, 2, joins.join('\n'));
  await sql`ANALYZE task_runs`; await sql`ANALYZE tasks`;
  for (const statement of joins) {
    const plan = await pgPlan(store, statement);
    assert.match(plan, /(Index Scan using|Bitmap Index Scan on) task_runs_running\b/, `${statement}\n${plan}`);
    assert.doesNotMatch(plan, /Seq Scan/, `${statement}\n${plan}`);
  }
  // The board's list reads the partial index in its order: no sort of the project's runs.
  const [list] = joins.filter(statement => /ORDER BY r\.started_at,r\.id/.test(statement));
  const listPlan = await pgPlan(store, list, { bitmap: false });
  assert.match(listPlan, /Index Scan using task_runs_running on task_runs r/, listPlan);
  assert.doesNotMatch(listPlan, /Sort Key/, listPlan);

  // A role with no history must not restart the project history scan. Exercise the actual
  // recent=1 query against the same 600 runs, with all but one role unused.
  const pool = await pgStatements(store, () => roleBoard(store, 'r1', new URL('http://local/role-board?recent=1')));
  assert.deepEqual(pool.result.roles.find(r => r.role === 'dev').recent.map(t => t.id), ['hist-599', 'hist-598']);
  const recent = pool.calls.filter(c => /FROM tasks t JOIN task_runs r/.test(c.statement));
  assert.equal(recent.length, 1, pool.seen.join('\n'));
  const [{ 'QUERY PLAN': [profile] }] = await sql.unsafe(
    'EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ' + recent[0].statement, recent[0].parameters);
  const nodes = node => [node, ...(node.Plans ?? []).flatMap(nodes)];
  const plan = nodes(profile.Plan);
  assert.ok(plan.some(node => node['Node Type'] === 'WindowAgg'));
  // Per-key index lookups are fine. Large scans of either input must run only once.
  for (const relation of ['tasks', 'task_runs']) {
    const scans = plan.filter(node => node['Relation Name'] === relation &&
      node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0) >= 600);
    assert.ok(scans.reduce((total, scan) => total + scan['Actual Loops'], 0) <= 1, JSON.stringify(scans));
  }
});

// Production: hourly pruneFiltered scanned dispatch_events (~3.7 s), and GET /api/board/prs & /api/board/issues loaded
// every historical closed PR/Issue context row across the whole repository (3.1-7.8 s).
test('pruneFiltered uses its partial index and board context maps narrow queries to displayed object numbers across chunks', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  const nowMs = Date.parse('2026-11-28T00:00:00Z');
  const oldIso = new Date(nowMs - 40 * 86400_000).toISOString();
  const recentIso = new Date(nowMs - 2 * 86400_000).toISOString();

  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r1','o/r1','o','a')");
  // The tasks go to PostgreSQL after the board objects, whose rows the tasks' triggers then update.
  const sha1 = '1'.repeat(40), sha2 = '2'.repeat(40), tasks = [];
  const insTask = { run: (id, kind, status, summary, number, sha, result, created, updated) => tasks.push({ id, repository_id: 'r1', kind, status, summary,
    object_number: number, head_sha: sha, result: JSON.parse(result), created_at: created, updated_at: updated }) };
  // Open Issue #1 -> development task -> bot PR #1 with checks + review task + dispatch events + progress.
  insTask.run('dev-issue-1', 'development.issue', 'pr_opened', 'dev 1', 1, sha1, JSON.stringify({ pr_number: 1, pr_url: 'https://github.com/o/r1/pull/1' }), recentIso, recentIso);
  insTask.run('rev-pr-1', 'review.pr', 'succeeded', 'rev pr 1', 1, sha1, JSON.stringify({ conclusion: 'ready_for_development', recommendation: 'LGTM' }), recentIso, recentIso);
  insTask.run('rev-pr-2', 'review.pr', 'succeeded', 'rev pr 2', 2, sha2, JSON.stringify({ conclusion: 'ready_for_development', recommendation: 'Looks fine' }), recentIso, recentIso);
  insTask.run('rev-pr-515', 'review.pr', 'succeeded', 'rev closed 515', 515, sha2, JSON.stringify({ conclusion: 'ready_for_development', recommendation: 'Chunk 2 PR' }), recentIso, recentIso);
  insTask.run('dev-issue-515', 'development.issue', 'pr_opened', 'dev closed 515', 515, sha2, JSON.stringify({ pr_number: 515 }), recentIso, recentIso);
  await seed(store, "INSERT INTO policies(repository_id) VALUES('r1')");
  // Closed historical PRs and Issues (should NOT be read when listing open objects) + open objects + >500 closed objects,
  // the size the SQLite board once read in chunks, when include_closed=1.
  const objects = [];
  for (let n = 1; n <= 520; n++) {
    const state = n <= 3 ? 'open' : 'closed';
    objects.push({ repository_id: 'r1', object_type: 'pr', object_number: n, title: `PR #${n}`, github_state: state, draft: 0, last_seen: recentIso });
    objects.push({ repository_id: 'r1', object_type: 'issue', object_number: n, title: `Issue #${n}`, github_state: state, draft: null, last_seen: recentIso });
  }
  await store.pg.sql`INSERT INTO board_objects ${store.pg.sql(objects)}`;
  await store.pg.sql`INSERT INTO commit_checks ${store.pg.sql([sha1, sha2].map((sha, i) => ({ repository_id: 'r1', head_sha: sha, check_key: 'ci', name: 'CI',
    status: 'completed', conclusion: i ? 'failure' : 'success', updated_at: recentIso })))}`;

  // Another project's tasks, bot PRs and checks, so the plans below are those of a database with history.
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('r2','o/r2','o','a')");
  const noise = 3000;
  for (let i = 0; i < noise; i++) tasks.push({ id: `noise-${i}`, repository_id: 'r2', kind: i % 2 ? 'review.pr' : 'development.issue', status: 'succeeded',
    summary: 'noise', object_number: 1000 + i, head_sha: null, result: {}, created_at: oldIso, updated_at: oldIso });
  await store.pg.sql`INSERT INTO tasks ${store.pg.sql(tasks)}`;
  await store.pg.sql`INSERT INTO bot_pull_requests ${store.pg.sql(Array.from({ length: noise }, (_, i) => ({ repository_id: 'r2', number: 10000 + i, pr_id: `PR_${10000 + i}`,
    author_id: '9', head_repository_id: 'r2', branch: `bot/${10000 + i}`, sha: String(i).padStart(40, '0'), source_task_id: `noise-${i}`, revisions: 0 })))}`;
  await store.pg.sql`INSERT INTO commit_checks ${store.pg.sql(Array.from({ length: noise }, (_, i) => ({ repository_id: 'r2', head_sha: String(i).padStart(40, '0'),
    check_key: 'ci', name: 'CI', status: 'completed', conclusion: 'success', updated_at: oldIso })))}`;

  await seed(store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('r1',1,'PR_1','9','r1','bot/1',?,'dev-issue-1',2)", sha1);
  await seed(store, "INSERT INTO bot_pull_requests(repository_id,number,pr_id,author_id,head_repository_id,branch,sha,source_task_id,revisions) VALUES('r1',515,'PR_515','9','r1','bot/515',?,'dev-issue-515',1)", sha2);
  await store.pg.sql`INSERT INTO issue_development_progress(task_id,repository_id,number,language,milestones,final,next_at,created_at,updated_at)
    VALUES('dev-issue-1','r1',1,'en',${JSON.stringify({ plan: { conclusion: 'plan ok' } })},0,0,${recentIso},${recentIso})`;

  const dispatchRows = [];
  const add = (id, type, object_type, object_number, state, decision, reason, at) =>
    dispatchRows.push({ id, event_key: id, repository_id: 'r1', source: 'github', type, object_type, object_number, state, decision, reason,
      facts: '{}', options: '[]', summary: '', thread_key: 'r1:' + object_type + ':' + object_number, created_at: at, decided_at: at });
  for (let i = 0; i < 300; i++) add(`dec-${i}`, 'pull_request.opened', 'pr', 1000+i, 'decided', 'ignore', 'old', oldIso);
  for (let i = 0; i < 10; i++) {
    add(`filt-old-${i}`, 'pull_request.opened', 'pr', 2000+i, 'filtered', 'ignore', 'old filtered', oldIso);
    add(`filt-new-${i}`, 'pull_request.opened', 'pr', 2100+i, 'filtered', 'ignore', 'new filtered', recentIso);
  }
  add('ev-pr-1', 'review.published', 'pr', 1, 'decided', 'ignore', 'reviewed', recentIso);
  add('ev-issue-1', 'issue.opened', 'issue', 1, 'decided', 'create', 'started', recentIso);
  // Another project's event history, so the board's event read probes dispatch_events_object per shown object.
  for (let i = 0; i < noise; i++) {
    const objectType = i % 2 ? 'pr' : 'issue';
    dispatchRows.push({ id: `noise-ev-${i}`, event_key: `noise-ev-${i}`, repository_id: 'r2', source: 'github', type: `${objectType === 'pr' ? 'pull_request' : 'issues'}.opened`,
      object_type: objectType, object_number: 1000 + i, state: 'decided', decision: 'ignore', reason: 'noise', facts: '{}', options: '[]', summary: '',
      thread_key: `r2:${objectType}:${1000 + i}`, created_at: oldIso, decided_at: oldIso });
  }
  await store.pg.sql`INSERT INTO dispatch_events ${store.pg.sql(dispatchRows)}`;

  // 1. pruneFiltered partial index plan + behavior
  const { result: pruned, seen: pruneSeen } = await pgStatements(store, () => pruneFiltered(store, nowMs));
  assert.equal(pruned, 10);
  assert.equal(copyGet(store, "SELECT count(*) n FROM dispatch_events WHERE state='filtered'").n, 10);
  const prunePlan = await pgPlan(store, pruneSeen.find(sql => sql.startsWith('DELETE FROM dispatch_events')));
  assert.match(prunePlan, /dispatch_events_filtered/, prunePlan);
  assert.doesNotMatch(prunePlan, /Seq Scan on dispatch_events/, prunePlan);

  // 2. Open PR & Issue board list + detail queries read the shown objects' rows through their keys.
  const admin = { id: 'admin', role: 'super_admin' };
  const { result: [openPrs, prDetail, openIssues, issueDetail, allPrs, allClosedPrs, allClosedIssues], seen } = await pgStatements(store, async () => [
    await listBoardPrs(store, admin, new URL('http://local/api/board/prs?repository_id=r1&limit=20')),
    await boardPrDetail(store, admin, 'r1', 1),
    await listBoardIssues(store, admin, new URL('http://local/api/board/issues?repository_id=r1&limit=20')),
    await boardIssueDetail(store, admin, 'r1', 1),
    // More than 500 objects (and PR/Issue #515 among them) with include_closed=1.
    await listBoardPrs(store, admin, new URL('http://local/api/board/prs?repository_id=r1&include_closed=1&q=515')),
    await listBoardPrs(store, admin, new URL('http://local/api/board/prs?repository_id=r1&include_closed=1&limit=100')),
    await listBoardIssues(store, admin, new URL('http://local/api/board/issues?repository_id=r1&include_closed=1&limit=100')),
  ]);

  assert.equal(openPrs.total, 3);
  const openPr1 = openPrs.prs.find(p => p.number === 1);
  assert.equal(openPr1.is_bot_pr, true);
  assert.equal(openPr1.bot_pr.source_issue_number, 1);
  assert.equal(openPr1.checks.passed, 1);
  assert.equal(openPr1.review.recommendation, 'LGTM');
  assert.equal(openPrs.prs.find(p => p.number === 2).checks.failed, 1);
  assert.equal(prDetail.pr.number, 1);
  assert.equal(prDetail.pr.checks.passed, 1);

  assert.equal(openIssues.total, 3);
  const openIssue1 = openIssues.issues.find(i => i.number === 1);
  assert.equal(openIssue1.pr.number, 1);
  assert.equal(openIssue1.pr.checks.passed, 1);
  assert.equal(issueDetail.issue.pr.number, 1);

  assert.equal(allPrs.prs[0].review.recommendation, 'Chunk 2 PR');
  assert.equal(allClosedPrs.total, 520, 'include_closed PR list returns all 520 objects');
  assert.equal(allClosedIssues.total, 520, 'include_closed Issue list returns all 520 objects');

  // Each context read joins the shown keys to an index of its table, never reading a table whole.
  const contextQueries = seen.filter(sql => /FROM "?(?:board_pr_tasks|board_issue_tasks|bot_pull_requests|commit_checks|dispatch_events)"? \w+\s+JOIN unnest\b/.test(sql));
  assert.ok(contextQueries.length >= 8, `expected narrowed context queries, got ${contextQueries.length}\n${seen.join('\n')}`);
  await store.pg.sql`ANALYZE board_pr_tasks, board_issue_tasks, bot_pull_requests, commit_checks, dispatch_events`;
  for (const sql of contextQueries) {
    const plan = await pgPlan(store, sql);
    assert.doesNotMatch(plan, /Seq Scan on (?:board_pr_tasks|board_issue_tasks|bot_pull_requests|commit_checks|dispatch_events)\b/, `${sql}\n${plan}`);
    const table = /FROM "?(\w+)/.exec(sql)[1];
    const index = { board_pr_tasks: 'board_pr_tasks_repo_num', board_issue_tasks: 'board_issue_tasks_repo_num', commit_checks: 'commit_checks_pkey',
      dispatch_events: 'dispatch_events_object', bot_pull_requests: 'bot_pull_requests_pkey' }[table];
    assert.match(plan, new RegExp(`using ${index} on ${table}\\b`), `${sql}\n${plan}`);
  }
});

// Production: GET /api/environments/:id sorted a repository's tasks with TEMP B-TREE FOR ORDER BY (2.28 s).
test('repository task history pages read tasks_repo_created in order without a temp B-tree', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  await seed(store, "INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo','o/r','o','a')");
  await seed(store, "INSERT INTO policies(repository_id) VALUES('repo')");
  for (let i = 0; i < 30; i++) {
    const ts = new Date(Date.parse('2026-11-24T00:00:00Z') + i * 1000).toISOString();
    await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,updated_at) VALUES(?,'repo','review.pr','succeeded','s',?,?)", `t-${i}`, ts, ts);
  }
  // The project page and the console's task list read PostgreSQL: one project is an equality, so the index gives the
  // page in order.
  const { seen: detail } = await pgStatements(store, () => new ProjectService(store, { call: async () => null }).detail('repo'));
  const { seen: pg } = await pgStatements(store, () => queries(store, { id: 'admin', role: 'super_admin' }, new URL('http://local/api/tasks?repository_id=repo&limit=20')));
  const [list] = pg.filter(sql => /SELECT t\.id, "t"\."created_at" AS sort_key FROM tasks t WHERE/.test(sql));
  assert.ok(list, pg.join('\n'));
  const taskPages = detail.filter(sql => /FROM tasks WHERE repository_id=\$1\s+ORDER BY created_at DESC,\s*id DESC LIMIT/.test(sql));
  assert.equal(taskPages.length, 1, detail.join('\n'));
  for (const sql of [list, ...taskPages]) {
    const plan = await pgPlan(store, sql, { bitmap: false });
    assert.match(plan, /Index (?:Only )?Scan (?:Backward )?using tasks_repo_created on tasks/, `${sql}\n${plan}`);
    assert.doesNotMatch(plan, /Sort Key/, `${sql}\n${plan}`);
  }
});

// Production: a model's connectivity (the roles page, get_effective_config) read through model_request_repo_date
// (repository_id=? AND requested_at>?) and checked every request of the project since the model changed for its model id:
// 13–34 s per model that the project had not used lately.
test("model connectivity seeks the project's latest finished request to that model", async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  // The ledger lives in PostgreSQL, whose foreign keys need the projects.
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','fixture','bot_account',NULL,'{}','now')");
  for (const id of ['101', '202']) await seed(store, 'INSERT INTO repositories VALUES(?,?,?,?)', id, 'fixture/' + id, '1', 'a');
  const request = async (id, repository, model, requestedAt, state, finishedAt = null, status = null) => await seed(store,
    'INSERT INTO model_requests(id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state) VALUES(?,?,?,?,?,?,?,?,?)',
    id, repository, id, model, model, requestedAt, finishedAt, status, state);
  await request('before-change', '101', 'm1', '2026-11-02T00:00:00.000Z', 'received', '2026-11-02T00:00:01.000Z', 200);
  await request('failed', '101', 'm1', '2026-11-10T10:00:00.000Z', 'http_error', '2026-11-10T10:00:05.000Z', 502);
  await request('same-time', '101', 'm1', '2026-11-10T10:00:00.000Z', 'received', '2026-11-10T10:00:09.000Z', 200);
  await request('pending', '101', 'm1', '2026-11-10T11:00:00.000Z', 'pending');
  await request('other-model', '101', 'm2', '2026-11-11T00:00:00.000Z', 'http_error', '2026-11-11T00:00:01.000Z', 401);
  await request('other-project', '202', 'm1', '2026-11-12T00:00:00.000Z', 'http_error', '2026-11-12T00:00:01.000Z', 401);
  await request('m3-err', '101', 'm3', '2026-11-10T12:00:00.000Z', 'transport_error', '2026-11-10T12:00:02.000Z');
  await request('m4-old-ok', '101', 'm4', '2026-11-04T00:00:00.000Z', 'received', '2026-11-04T00:00:01.000Z', 200);
  await store.pg.sql`INSERT INTO model_requests(id,repository_id,request_id,model_id,model_name,requested_at,state)
    SELECT 'p-'||i,'101','p-'||i,'m4','m4','2026-11-05'::date + i * interval '1 minute','pending' FROM generate_series(1,64) i`;
  const cache = new Map();
  const { result: status, seen } = await pgStatements(store, () => modelConnectivity(store, '101', { id: 'm1', model_name: 'm1', updated_at: '2026-11-03T00:00:00.000Z', version: 1 }, cache));
  // The newest finished request of this model in this project; on equal times the greater id.
  assert.deepEqual([status.state, status.source, status.checked_at, status.http_status], ['ok', 'relay', '2026-11-10T10:00:09.000Z', 200]);
  const lookup = id => modelConnectivity(store, '101', { id, model_name: id, updated_at: '2026-11-03T00:00:00.000Z', version: 1 }, cache);
  const cached = await pgStatements(store, () => lookup('m1'));
  assert.deepEqual(cached.result, status);
  assert.equal(cached.seen.filter(q => /FROM model_requests/.test(q)).length, 0);
  const http = await lookup('m2'), transport = await lookup('m3');
  assert.deepEqual([http.state, http.source, http.http_status, http.error], ['failed', 'relay', 401, 'HTTP 401']);
  assert.deepEqual([transport.state, transport.source, transport.http_status, transport.error], ['failed', 'relay', null, 'transport_error']);
  assert.equal((await lookup('m4')).state, 'untested', 'read at most 64 pending rows');
  const requests = seen.filter(sql => /FROM model_requests/.test(sql));
  assert.equal(requests.length, 2);
  const [sql] = requests;
  const plan = await pgPlan(store, sql, { bitmap: false });
  // The index gives the requests newest first; only requests of one same time are sorted by id (an incremental sort
  // presorted by requested_at), never all of them.
  assert.match(plan, /Index Scan Backward using model_request_repo_model on model_requests[^\n]*\n\s+Index Cond: \(\(repository_id = \$1\) AND \(model_id = \$2\) AND \(requested_at >= \$3\)\)/, plan);
  assert.doesNotMatch(plan, /^\s*(?:->\s+)?Sort\s+\(/m, plan);
  if (/Incremental Sort/.test(plan)) assert.match(plan, /Presorted Key: requested_at\n/, plan);
});

test('skill_bundle_revisions content_hash lookups use covering index without reading files overflow pages', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const files = { '.agents/skills/ops/SKILL.md': '---\nname: ops\ndescription: Ops.\n---\n' + 'x'.repeat(2048) };
  for (let i = 1; i <= 20; i++) {
    await seed(store,
      'INSERT INTO skill_bundle_revisions VALUES(?,?,?,?,?,?,?)',
      '101', '@role-skills/manager', i, JSON.stringify({ type: 'role_skills', role: 'manager' }),
      JSON.stringify([{ path: 'repository/ops/SKILL.md', content: 'y'.repeat(4096) }]), `old-hash-${i}`, '2026-11-26T00:00:00.000Z',
    );
  }
  const { seen } = await pgStatements(store, async () => {
    const pinnedRepo = await pinRepositorySkillEntries(store, '101', 'a'.repeat(40), files, true);
    const pin = sha => roleSkills(store, '101', { id: 'manager', kind: 'controller' }, [], true, { sha, files });
    const pinnedRole = await pin('a'.repeat(40)), reusedRole = await pin('b'.repeat(40));
    assert.ok(pinnedRepo && pinnedRole && reusedRole);
    assert.equal(reusedRole.revision, pinnedRole.revision);
  });
  const hashQueries = seen.filter(sql => /FROM skill_bundle_revisions/.test(sql) && /content_hash=/.test(sql));
  assert.equal(hashQueries.length, 3);
  for (const sql of hashQueries) {
    const plan = await pgPlan(store, sql, { bitmap: false });
    assert.match(plan, /Index Only Scan using skill_bundle_revision_hash/, plan);
    assert.doesNotMatch(plan, /Seq Scan|Sort\s+\(/, plan);
  }
});

test('collaboration workbench queries read tasks, commit_checks, and ignored dispatch_events via indexes without full table scans', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 11));
  t.after(() => store.close());
  await seed(store, "INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','A','bot_account',NULL,'{}','2026-01-01')");
  await seed(store, "INSERT INTO repositories VALUES('101','org/repo','10','a')");
  await seed(store, "INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
  const now = new Date().toISOString();
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES('t-run','101','task.request','running','Running task',1,?,?)", now, now);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES('t-blk','101','review.issue','failed','Failed task',2,?,?)", now, now);
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES('t-done','101','review.issue','succeeded','Done task',3,?,?)", now, now);
  await seed(store, "INSERT INTO dispatch_events(id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,decision,reason,created_at,decided_at) VALUES('ev-1','101','k1','issues.opened','github','issue',4,'Issue 4','{}','[]','decided','ignore','Duplicate issue',?,?)", now, now);
  await seed(store, "INSERT INTO commit_checks(repository_id,head_sha,check_key,name,status,conclusion,details_url,updated_at) VALUES('101','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','ci:unit','unit','completed','success','',?)", now);

  const { seen } = await pgStatements(store, async () => {
    await queryRepoWorkbench(store, { repoId: '101', canWriteTasks: true, activityFilter: 'all', activityLimit: 20, activityOffset: 0, nowMs: Date.now() });
    await queryRepoWorkbenchStatus(store, { repoId: '101' });
    await queryGlobalWorkbench(store, { accessSql: '1=1', accessArgs: [], repoId: null, section: 'all', limit: 50, offset: 0, includeStartRequests: false, writableRepoIds: null });
  });
  // The AI navigation total and the running-page search both need the small open-task index.
  for (const query of ['', 'Running']) {
    const page = await pgStatements(store, () => queryRepoWorkbench(store, {
      repoId: '101', canWriteTasks: true, work: { group: 'all', limit: 20, offset: 0, query },
    }));
    assert.deepEqual(page.result.counts, { running: 1, queued: 0, blocked: 0 });
    const counts = page.seen.filter(statement => /AS running,/.test(statement) && /AS blocked/.test(statement));
    assert.equal(counts.length, 1, page.seen.join('\n'));
    const plan = await pgPlan(store, counts[0]);
    assert.match(plan, /board_tasks_open_(?:repo_status|status_updated)\b/, plan);
  }
  const tasks = seen.filter(sql => /FROM tasks\b/.test(sql));
  const ignored = seen.filter(sql => /FROM dispatch_events\b/.test(sql) && /decision='ignore'/.test(sql));
  const checks = seen.filter(sql => /FROM commit_checks\b/.test(sql));
  assert.ok(tasks.length >= 4 && ignored.length >= 2 && checks.length >= 1);
  for (const sql of [...tasks, ...ignored, ...checks]) {
    const plan = await pgPlan(store, sql);
    assert.doesNotMatch(plan, /Seq Scan on (?:tasks|dispatch_events|commit_checks)\b/, sql + '\n' + plan);
    if (ignored.includes(sql)) assert.match(plan, /dispatch_events_(?:repo_ignore|repository)/, plan);
  }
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
  await seed(store, "INSERT INTO policies(repository_id) VALUES('101')");
  // Give the planner a project's waiting backlog and many distinct deliveries, as on the hot path.
  const pgSetup = store.pg.sql;
  await pgSetup`INSERT INTO dispatch_events
      (id,repository_id,event_key,type,source,delivery_id,summary,facts,options,thread_key,created_at)
    SELECT 'unrelated-'||n,'101','unrelated-'||n,'issue.updated','github','delivery-'||n,'','{}','[]','101:issue:1',${now}
    FROM generate_series(1,1000) n`;
  await pgSetup`ANALYZE dispatch_events`;
  // A waiting task's fuzzy subscription whose workflow matches e2e.yml while object_number misses empty pull_requests[],
  // so the delivery goes to the coalesced fallback check.
  await seed(store, "INSERT INTO tasks(id,repository_id,kind,status,summary,created_at,updated_at) VALUES('task','101','task.request','waiting_event','Waiting',?,?)", now, now);
  await seed(store, `INSERT INTO event_subscriptions(id,repository_id,task_id,events,hints,timeout_at,created_at,updated_at)
    VALUES('sub','101','task','["workflow_run"]','{"workflow":"e2e.yml","object_number":42}',?,?,?)`, Date.now() + 600_000, now, now);
  const raw = Buffer.from(JSON.stringify({ action: 'completed', repository: { id: 101, full_name: 'fixture/project-101', owner: { id: 10 } },
    workflow_run: { id: 8802, name: 'Nightly E2E', path: '.github/workflows/e2e.yml', status: 'completed', conclusion: 'failure', head_sha: 'a'.repeat(40), head_branch: 'main' } }));
  const signature = 'sha256=' + createHmac('sha256', 'secret').update(raw).digest('hex');
  const { result: { status, response }, seen: pg } = await pgStatements(store, () =>
    ingest(store, 'acc', 'ep', { 'x-github-delivery': 'delivery-1', 'x-github-event': 'workflow_run', 'x-hub-signature-256': signature }, raw, true));
  const { result: { events }, seen: listing } = await pgStatements(store, () => queries(store, { id: 'admin', role: 'super_admin' }, new URL('http://local/api/events?limit=50')));
  assert.equal(status, 200);
  assert.deepEqual(events.map(event => [event.id, event.dispatch.map(item => item.type)]), [[response.record_id, ['subscription.check']]]);
  const check = pg.find(sql => /FROM dispatch_events WHERE repository_id=\$\d+ AND delivery_id=\$\d+/.test(sql));
  assert.ok(check, pg.join('\n'));
  const pgLookup = await pgPlan(store, check);
  assert.match(pgLookup, /dispatch_events_delivery/, pgLookup);
  assert.doesNotMatch(pgLookup, /Seq Scan on dispatch_events/, pgLookup);
  // The event list reads its page's dispatch events in PostgreSQL, by delivery id.
  const listed = listing.find(sql => /FROM dispatch_events\s+WHERE delivery_id=ANY\(/.test(sql));
  assert.ok(listed, listing.join('\n'));
  const listedPlan = await pgPlan(store, listed);
  assert.match(listedPlan, /dispatch_events_delivery/, listedPlan);
});

test('management history pagination and stream polling use indexes without full scans or sorting messages', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const now = new Date().toISOString();
  await seed(store, "INSERT INTO users(id,username,password_hash,role,active) VALUES('u-plan','admin-plan','h','super_admin',1)");
  const principalId = copyGet(store, "SELECT id FROM principals WHERE user_id='u-plan'").id;
  await seed(store, "INSERT INTO management_conversations(id,principal_id,tenant_id,scope,created_at) VALUES('c-plan',?,'','platform',?)", principalId, now);
  const messages = [], events = [];
  for (let i = 1; i <= 25; i++) {
    const id = 'm-' + i;
    messages.push({ id, conversation_id: 'c-plan', source_message: 'src-' + i, input: JSON.stringify({ content: 'turn ' + i }), state: i === 25 ? 'running' : 'completed',
      authorization_revision: 1, created_at: now, updated_at: now });
    events.push({ message_id: id, type: 'running', data: '{}', created_at: now }, { message_id: id, type: 'reply', data: JSON.stringify({ text: 'ok ' + i }), created_at: now });
  }
  await store.pg.sql`INSERT INTO management_messages ${store.pg.sql(messages)}`;
  await store.pg.sql`INSERT INTO management_events ${store.pg.sql(events)}`;
  // A restart settles the turn that was running.
  await settleManagementState(store);

  const agent = new ManagementAgent(store, new ManagementService(store, new RuleService(store), new TaskCommands(store)));
  const actor = resolvePrincipalActor(store, principalId, undefined, undefined, 'web');
  const { result: [first, older, poll], seen } = await pgStatements(store, async () => {
    const first = await agent.historyPage(actor, 'c-plan', { limit: 15 });
    return [first, await agent.historyPage(actor, 'c-plan', { before: first.oldest_cursor, limit: 15 }), await agent.streamPoll(actor, 'c-plan', first.latest_sequence)];
  });

  assert.equal(first.messages.length, 15);
  assert.equal(first.has_older, true);
  assert.equal(older.messages.length, 10);
  assert.equal(older.has_older, false);
  assert.equal(older.oldest_cursor, null);
  assert.equal(poll.has_active, false, 'a restart marks stale running turns interrupted');

  const plans = async pattern => {
    const found = [...new Set(seen.filter(sql => pattern.test(sql)))];
    return Promise.all(found.map(sql => pgPlan(store, sql)));
  };
  const messagePages = await plans(/SELECT seq AS _rowid,id,conversation_id/);
  assert.equal(messagePages.length, 2);
  for (const p of messagePages) { assert.match(p, /management_messages_order/, p); assert.doesNotMatch(p, /\bSort\b/, p); }
  const eventPages = await plans(/FROM management_events\s+WHERE message_id=ANY/);
  assert.equal(eventPages.length, 1);
  for (const p of eventPages) assert.doesNotMatch(p, /Seq Scan on management_events/, p);
  for (const p of await plans(/AS latest_sequence FROM/)) { assert.doesNotMatch(p, /Seq Scan on management_(events|messages)/, p); assert.match(p, /Index Cond: \(message_id = m\.id\)/, p); }
  const activeChecks = await plans(/SELECT 1 FROM management_messages WHERE conversation_id=\$1.*state IN \('pending','running','paused','queued'\)/s);
  assert.equal(activeChecks.length, 1);
  assert.match(activeChecks[0], /management_messages_active/, activeChecks[0]);
  // streamPoll never fetches 100 history message rows.
  assert.equal(seen.some(sql => /SELECT \* FROM management_messages/.test(sql)), false);
});

// The console's lists read PostgreSQL (W11c). At 200k tasks the project list's running and queued counts walked every
// task and the task list across every project sorted all of them: 0027's indexes serve both. The states are written out,
// so the partial index applies to any plan.
test('the task list across projects and the project activity counts read 0027 indexes', async t => {
  const store = await openStore(':memory:', Buffer.alloc(32, 3)); t.after(() => store.close());
  const admin = { id: 'admin', role: 'super_admin', repositories: [] };
  const statement = async (url, pattern) => {
    const { seen } = await pgStatements(store, () => queries(store, admin, new URL(url)));
    const found = seen.find(sql => pattern.test(sql));
    assert.ok(found, seen.join('\n'));
    return found;
  };
  const index = name => new RegExp(`Index (?:Only )?Scan(?: Backward)? using ${name} on tasks|Bitmap Index Scan on ${name}\\b`);
  const page = await statement('http://local/api/tasks?limit=50', /SELECT t\.id, "t"\."created_at" AS sort_key FROM tasks t WHERE/);
  const pagePlan = await pgPlan(store, page, { bitmap: false });
  assert.match(pagePlan, index('tasks_created'), pagePlan);
  assert.doesNotMatch(pagePlan, /Sort Key/, pagePlan);
  const { seen } = await pgStatements(store, () => projectActivity(store.pg.sql));
  const activityPlan = await pgPlan(store, seen[0]);
  assert.match(activityPlan, index('tasks_activity'), activityPlan);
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
  // - 2,500 subscription.check events across 500 threads (older seq than core events)
  // - 1,000 core events across 200 threads/objects
  const nowAt = '2026-12-23T00:00:00.000Z';
  const futureMs = Date.now() + 3_600_000;
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,next_run_at,created_at)
    VALUES ('hot-head','r1','hot-head','pull_request.updated','github','pr',999,'hot head','{}','[]','pending','r1:pr:999',${futureMs},${nowAt})`;
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,next_run_at,created_at)
    SELECT 'hot-'||n,'r1','hot-'||n,'pull_request.updated','github','pr',999,'hot','{}','[]','pending','r1:pr:999',0,${nowAt}
    FROM generate_series(1, 1500) n`;
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,next_run_at,created_at)
    SELECT 'sub-'||n,'r1','sub-'||n,'subscription.check','github',NULL,NULL,'sub','{}','[]','pending','r1:sub:'||(n % 500),0,${nowAt}
    FROM generate_series(1, 2500) n`;
  await sql`INSERT INTO dispatch_events (id,repository_id,event_key,type,source,object_type,object_number,summary,facts,options,state,thread_key,next_run_at,created_at)
    SELECT 'core-'||n,'r2','core-'||n,'issue.updated','github','issue',1 + (n % 200),'core','{}','[]','pending','r2:issue:'||(1 + (n % 200)),0,${nowAt}
    FROM generate_series(1, 1000) n`;

  const started = performance.now();
  const { result: claimed, calls } = await pgStatements(store, () => claimDispatchEvent(store));
  const elapsedMs = performance.now() - started;

  assert.equal(claimed?.id, 'core-1', 'must claim the earliest due core head ahead of earlier subscription.check backlog and delayed hot thread');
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
