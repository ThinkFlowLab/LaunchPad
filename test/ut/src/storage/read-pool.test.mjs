import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Store } from '../../../../dist/storage/database.js';
import { StorageReport } from '../../../../dist/app/storage.js';
import { costsApi } from '../../../../dist/metrics/api.js';
import { boardApi } from '../../../../dist/board/api.js';
import { workbenchApi } from '../../../../dist/board/workbench.js';
import { queriesAsync } from '../../../../dist/app/queries.js';
import { ProjectService } from '../../../../dist/projects/service.js';
import { recentProjectLogs } from '../../../../dist/projects/recent-logs.js';

function fileStore(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'read-pool-'));
  const dbPath = join(dir, 'control.sqlite');
  const store = new Store(dbPath, Buffer.alloc(32, 7), options);
  t.after(async () => {
    await store.closeAsync();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, store };
}

test('WAL read-only worker pool executes heavy concurrent reads without blocking the main event loop and forwards slow-sql telemetry', async t => {
  const logs = [];
  const { store } = fileStore(t, { slowSqlMs: 15, readWorkers: 2, log: line => logs.push(line) });
  store.run("INSERT INTO settings VALUES('initial_key', 'v1')");

  // Measure main-thread event-loop blocking with a generous margin (docs/design/testing-architecture.md §4).
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  t.after(() => delay.disable());

  const heavySql = `WITH RECURSIVE cnt(x) AS (
    SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 180000
  ) SELECT sum(x) AS total, count(*) AS n FROM cnt WHERE x > ?`;

  // Run 4 heavy read queries concurrently across the worker pool while the main thread also writes.
  const reads = Promise.all([
    store.readPool.run('query.raw', { mode: 'get', sql: heavySql, args: [0] }),
    store.readPool.run('query.raw', { mode: 'get', sql: heavySql, args: [1] }),
    store.readPool.run('query.raw', { mode: 'get', sql: heavySql, args: [2] }),
    store.readPool.run('query.raw', { mode: 'get', sql: heavySql, args: [3] }),
  ]);

  // Interleaved main-thread single-writer commits must succeed without SQLITE_BUSY while workers read.
  for (let i = 0; i < 10; i++) {
    store.transaction(() => {
      store.run("INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", `k_${i}`, `val_${i}`);
    });
    await new Promise(resolve => setTimeout(resolve, 10));
  }

  const results = await reads;
  delay.disable();

  const expectedBase = (180000 * 180001) / 2;
  assert.equal(results[0].total, expectedBase);
  assert.equal(results[1].total, expectedBase - 1);
  assert.equal(results[2].total, expectedBase - 3);
  assert.equal(results[3].total, expectedBase - 6);

  // Worker immediately sees main-thread committed writes under WAL mode.
  const latest = await store.readPool.run('query.raw', {
    mode: 'get',
    sql: "SELECT value FROM settings WHERE key=?",
    args: ['k_9'],
  });
  assert.equal(latest?.value, 'val_9');

  const maxDelayMs = delay.max / 1e6;
  assert.ok(maxDelayMs < 500, `main thread event loop delay should stay bounded under generous ceiling (<500ms), got ${maxDelayMs.toFixed(1)} ms`);

  const status = store.readPoolStatus();
  assert.equal(status.mode, 'worker_pool');
  assert.ok(status.completed_jobs >= 5, `expected >=5 completed jobs, got ${status.completed_jobs}`);
  assert.equal(status.failed_jobs, 0);

  // Slow worker queries are forwarded to main-thread Store slowSql tracker and logger without leaking bound parameters.
  const sqlSummary = store.slowSql.summary();
  assert.ok(sqlSummary.totals.worker.count >= 1, `expected slow worker SQL count >= 1, got ${JSON.stringify(sqlSummary.totals)}`);
  assert.ok(sqlSummary.top_statements.some(s => s.source === 'worker' && s.fingerprint.includes('WITH RECURSIVE cnt')), JSON.stringify(sqlSummary.top_statements));
  assert.ok(logs.some(line => line.startsWith('[slow-sql]') && line.includes('[worker]') && line.includes('WITH RECURSIVE cnt')), logs.join('\n'));
  assert.ok(!logs.join('\n').includes('180000'), 'numeric literals must be normalized in worker SQL fingerprints');
});

test('read-only SQLite workers enforce read-only mode at the SQLite engine level', async t => {
  const { store } = fileStore(t, { readWorkers: 1 });
  await assert.rejects(
    store.readPool.run('query.raw', {
      mode: 'all',
      sql: "INSERT INTO settings(key,value) VALUES('worker_write','forbidden')",
    }),
    /readonly|read-only|query_only/i,
  );
  assert.equal(store.get("SELECT value FROM settings WHERE key='worker_write'"), undefined);
});

test(':memory: store falls back cleanly to main thread while file-backed store offloads costs, board, tasks, audit and storage refresh', async t => {
  // 1. In-memory store automatically uses main-thread fallback.
  const mem = new Store(':memory:', Buffer.alloc(32, 8));
  t.after(() => mem.close());
  assert.equal(mem.readPool, null);
  assert.equal(mem.canUseReadPool(), false);
  assert.equal(mem.readPoolStatus().mode, 'main_thread_fallback');

  // 2. File-backed store offloads heavy read endpoints to the read-only worker pool.
  const { store } = fileStore(t, { readWorkers: 2 });
  assert.equal(store.canUseReadPool(), true);
  store.transaction(() => {
    // Inside an open main-thread write transaction, worker offloading must be disabled so uncommitted writes are never missed.
    assert.equal(store.canUseReadPool(), false);
    store.run("INSERT INTO accounts(id,name,type,app_id,credentials,created_at) VALUES('a','Fixture','bot_account',NULL,'{}','2026-01-01')");
    store.run("INSERT INTO repositories VALUES('101','fixture/project-101','10','a')");
    store.run("INSERT INTO policies(repository_id,enabled) VALUES('101',1)");
    store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,object_number,created_at,updated_at) VALUES('t1','101','review.issue','succeeded','Review #1',1,'2026-11-20T01:00:00.000Z','2026-11-20T01:05:00.000Z')");
    store.run("INSERT INTO model_requests(id,task_id,repository_id,request_id,model_id,model_name,requested_at,finished_at,http_status,state,currency,input_per_million,output_per_million,cache_per_million,input_tokens,output_tokens,cached_input_tokens,cost) VALUES('mr1','t1','101','req1','m1','gpt-test','2026-11-20T01:01:00.000Z','2026-11-20T01:01:02.000Z',200,'received','USD',1,2,0.5,1000,500,0,0.002)");
    store.run("INSERT OR REPLACE INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen) VALUES('101','issue',1,'First issue','open',NULL,'2026-11-20T01:00:00.000Z')");
    store.run("INSERT OR REPLACE INTO board_objects(repository_id,object_type,object_number,title,github_state,draft,last_seen) VALUES('101','pr',2,'First PR','open',0,'2026-11-20T01:00:00.000Z')");
    store.audit('admin', 'test.action', 'res1', '101');
  });
  assert.equal(store.canUseReadPool(), true);

  const admin = { id: 'admin', role: 'super_admin', repositories: [] };
  const costs = await costsApi(store, admin, new URL('http://local/api/costs?from=2026-11-19&to=2026-11-21&currency=USD&timezone=UTC'));
  assert.equal(costs.summary.requests, 1);
  assert.equal(costs.days.length, 1);

  const issues = await boardApi(store, admin, 'GET', new URL('http://local/api/board/issues?repository_id=101'), {});
  assert.equal(issues.total, 1);
  const issueDetail = await boardApi(store, admin, 'GET', new URL('http://local/api/board/issues/101/1'), {});
  assert.equal(issueDetail.issue.number, 1);
  assert.equal(issueDetail.tasks_total, 1);

  const prs = await boardApi(store, admin, 'GET', new URL('http://local/api/board/prs?repository_id=101'), {});
  assert.equal(prs.total, 1);
  const prDetail = await boardApi(store, admin, 'GET', new URL('http://local/api/board/prs/101/2'), {});
  assert.equal(prDetail.pr.number, 2);

  const tasks = await queriesAsync(store, admin, new URL('http://local/api/tasks?repository_id=101&summary=1&flow=1'));
  assert.equal(tasks.tasks.length, 1);
  assert.equal(tasks.summary.all, 1);

  const audit = await queriesAsync(store, admin, new URL('http://local/api/audit'));
  assert.equal(audit.audit.length, 1);
  assert.equal(audit.audit[0].action, 'test.action');

  const wbRepo = await workbenchApi(store, admin, 'GET', new URL('http://local/api/repositories/101/workbench'));
  assert.equal(wbRepo.repository.id, '101');
  assert.ok(typeof wbRepo.revision === 'string' && wbRepo.revision.length > 0);
  const wbStatus = await workbenchApi(store, admin, 'GET', new URL('http://local/api/repositories/101/workbench/status'));
  assert.equal(wbStatus.repository_id, '101');
  assert.equal(wbStatus.revision, wbRepo.revision);
  const wbGlobal = await workbenchApi(store, admin, 'GET', new URL('http://local/api/workbench'));
  assert.equal(typeof wbGlobal.counts.total, 'number');

  const report = new StorageReport(store);
  await report.refresh();
  const status = store.readPoolStatus();
  assert.ok(status.completed_jobs >= 11, `expected all 11 offloaded read jobs to run in worker pool, got ${status.completed_jobs}`);

  // HttpError thrown inside the worker is faithfully revived with its status and code.
  await assert.rejects(
    boardApi(store, admin, 'GET', new URL('http://local/api/board/issues/101/999'), {}),
    err => err?.status === 404 && err?.code === 'board_issue_not_found',
  );
  await assert.rejects(
    workbenchApi(store, admin, 'GET', new URL('http://local/api/repositories/999/workbench')),
    err => err?.status === 404 && err?.code === 'repository_not_found',
  );
});

test('read-only worker pool recovers from an unexpected worker crash by respawning and retrying the idempotent read once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'read-pool-crash-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'crashed-once');
  const realWorker = pathToFileURL(join(process.cwd(), 'dist/storage/read-worker.js')).href;
  const crashWrapper = join(dir, 'crash-once-worker.mjs');
  writeFileSync(crashWrapper, `
    import { existsSync, writeFileSync } from 'node:fs';
    import { parentPort } from 'node:worker_threads';
    if (!existsSync(${JSON.stringify(marker)})) {
      writeFileSync(${JSON.stringify(marker)}, '1');
      parentPort.once('message', () => process.exit(42));
    } else {
      await import(${JSON.stringify(realWorker)});
    }
  `);

  const store = new Store(join(dir, 'control.sqlite'), Buffer.alloc(32, 9), {
    readWorkers: 1,
    readWorkerScript: pathToFileURL(crashWrapper),
  });
  store.run("INSERT INTO settings VALUES('survives', 'yes')");

  const row = await store.readPool.run('query.raw', {
    mode: 'get',
    sql: "SELECT value FROM settings WHERE key='survives'",
  });
  assert.equal(row?.value, 'yes');
  const status = store.readPoolStatus();
  assert.equal(status.restarts, 1, 'crash recovery should record one worker restart');
  assert.equal(status.completed_jobs, 1);

  await store.closeAsync();
  assert.equal(store.readPoolStatus().spawned_workers, 0);
  await assert.rejects(
    store.readPool.run('query.raw', { mode: 'get', sql: 'SELECT 1' }),
    /read_pool_closed/,
  );
});

test('Store.optimize runs bounded PRAGMA optimize safely on the single writer and records timestamp', t => {
  const { store } = fileStore(t, { readWorkers: 1 });
  const result = store.optimize(400);
  assert.equal(result.ok, true);
  assert.ok(result.at);
  assert.equal(store.readPoolStatus().last_optimize_at, result.at);

  // Refuses while inside an open transaction so it never disrupts an active writer.
  const nested = store.transaction(() => store.optimize(400));
  assert.equal(nested.ok, false);
  assert.equal(nested.error, 'busy_or_closed');
});

test('Store.readTransaction enforces read-only contract against nested writes, transactions, and afterCommit hooks', t => {
  const { store } = fileStore(t, { readWorkers: 0 });
  store.run("INSERT INTO settings VALUES('ro_check', 'ok')");

  // Nested readTransaction works and sees consistent reads.
  const val = store.readTransaction(() => store.readTransaction(() => store.get("SELECT value FROM settings WHERE key='ro_check'")?.value));
  assert.equal(val, 'ok');

  // Calling write primitives inside readTransaction fails cleanly and rolls back without corrupting transaction state.
  assert.throws(
    () => store.readTransaction(() => store.run("INSERT INTO settings VALUES('bad', '1')")),
    /readTransaction/,
  );
  assert.throws(
    () => store.readTransaction(() => store.transaction(() => store.run("INSERT INTO settings VALUES('bad2', '1')"))),
    /readTransaction/,
  );
  assert.throws(
    () => store.readTransaction(() => store.afterCommit(() => {})),
    /readTransaction/,
  );

  // Store remains healthy for subsequent write transactions and readTransaction nested inside a write transaction.
  let committed = false;
  store.transaction(() => {
    store.afterCommit(() => { committed = true; });
    assert.equal(store.readTransaction(() => store.get("SELECT value FROM settings WHERE key='ro_check'")?.value), 'ok');
    store.run("INSERT INTO settings VALUES('after_ro', 'yes')");
  });
  assert.equal(committed, true);
  assert.equal(store.get("SELECT value FROM settings WHERE key='after_ro'")?.value, 'yes');
});

// #1527: a project with thousands of tasks that has just gone quiet reads its recent commands with one cold index seek per
// task (seconds in production), so the environment page runs that read on the pool instead of the control plane's thread.
test("the environment page reads a project's recent commands on the read pool", async t => {
  const { store } = fileStore(t, { readWorkers: 1 });
  store.db.exec('PRAGMA foreign_keys=OFF');
  store.run("INSERT INTO repositories(id,full_name,owner_id,account_id) VALUES('repo','o/r','o','a')");
  store.run("INSERT INTO policies(repository_id) VALUES('repo')");
  store.run("INSERT INTO tasks(id,repository_id,kind,status,summary,object_number) VALUES('task','repo','review.pr','succeeded','s',7)");
  for (let i = 0; i < 40; i++) store.run('INSERT INTO task_logs(id,task_id,content,created_at) VALUES(?,?,?,?)', `log-${i}`, 'task',
    JSON.stringify(i % 2 ? { type: 'phase', phase: 'run' } : { type: 'command', command: `make ${i}`, exit_code: 0 }), `t${i}`);
  assert.equal(store.canUseReadPool(), true);
  const jobs = [], run = store.readPool.run.bind(store.readPool);
  store.readPool.run = (kind, ...rest) => { jobs.push(kind); return run(kind, ...rest); };
  // Spying on store.all would turn the pool off (canUseReadPool), so watch the main connection's statements instead.
  const prepare = store.db.prepare.bind(store.db), mainReads = [];
  store.db.prepare = sql => { if (/FROM task_logs\b/.test(sql)) mainReads.push(sql); return prepare(sql); };
  const detail = await new ProjectService(store, { call: async () => null }).detail('repo');
  delete store.db.prepare;
  assert.deepEqual(jobs, ['projects.recent_logs']);
  assert.deepEqual(mainReads, [], 'no task_logs statement runs on the main thread');
  assert.deepEqual(detail.commands.map(entry => entry.command), Array.from({ length: 20 }, (_, i) => `make ${38 - i * 2}`));
  assert.deepEqual(detail.commands[0], { task_id: 'task', kind: 'review.pr', object_number: 7, created_at: 't38', command: 'make 38', exit_code: 0, timed_out: false, error: null });
  assert.equal(recentProjectLogs(store, { repository_id: 'repo' }).length, 40, 'the same read runs synchronously without a pool');
});
