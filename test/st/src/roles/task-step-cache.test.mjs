import test from 'node:test';
import assert from 'node:assert/strict';
import { harness, setup, account, repository } from '../../../fixtures/helpers.mjs';
import { seed, pgStatements } from '../../../fixtures/store.mjs';
import { TaskEngine } from '../../../../dist/agent/engine.js';
import { traceEvent } from '../../../../dist/tasks/trace.js';

async function fixture(t) {
  const h = await harness(t, undefined, store => ({ engine: new TaskEngine(store, { call: async () => null }) }));
  const { admin } = await setup(h);
  const a = await account(admin);
  await repository(admin, a.id, '101');
  return { admin, h };
}

test('#296: task detail builds compact summaries for many completed runs without per-run history queries or model snapshots', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-perf','101','development.issue','completed','#296 detail summary budget','done','2026-12-05T08:00:00Z','2026-12-05T08:20:00Z')");
  for (let i = 0; i < 8; i++) {
    const runId = `run-perf-${i}`;
    const started = `2026-12-05T08:0${i}:05Z`;
    const ended = `2026-12-05T08:0${i}:50Z`;
    const at = `2026-12-05T08:0${i}:20Z`;
    const logAt = `2026-12-05T08:0${i}:25Z`;
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,'t-perf','execution',1,1,?,?,?,'{}','{}','dev','pi')", runId, started, ended, 'succeeded');
    await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor) VALUES
      ('t-perf','model_request',${JSON.stringify({ request_id: `req-perf-${i}`, state: 'received', http_status: 200, request_source: `model_requests:req-perf-${i}:request`, response_source: `model_requests:req-perf-${i}:response` })},${at},${runId},'framework')`;
    await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at) VALUES
      (${`log-perf-${i}`},'t-perf','101',${runId},${JSON.stringify({ type: 'model', content: `MODEL-TEXT-${i}` })},${logAt})`;
  }
  const { result: detail, seen } = await pgStatements(h.store, () => admin('/api/tasks/t-perf'));
  assert.equal(detail.status, 200);
  for (let i = 0; i < 8; i++) {
    const block = detail.value.role_runs.find(item => item.run_id === `run-perf-${i}`);
    assert.ok(block, `run-perf-${i}`);
    assert.deepEqual(block.steps_summary, { steps: 1, tools: 0, commands: 0, has_error: false }, `run-perf-${i} summary keeps one model step`);
    assert.equal(block.steps_loaded, false);
  }
  const modelSnapshotQueries = seen.filter(statement => /response_snapshot\s*,\s*response_ref\s+FROM\s+model_requests/i.test(statement));
  assert.equal(modelSnapshotQueries.length, 0, 'detail summary never reads model response snapshots for completed runs');
  assert.ok(seen.filter(statement => /\bFROM\s+model_requests\b/i.test(statement)).length <= 1, 'only the task-level metrics aggregate may touch model_requests');
  const perRunHistoryQueries = seen.filter(statement => /FROM\s+task_history\s+WHERE\s+task_id=\$\d+\s+AND\s+run_id=\$\d+/i.test(statement));
  assert.equal(perRunHistoryQueries.length, 0, 'detail summary does not run per-run task_history queries');
  const historyQueries = seen.filter(statement => /\bFROM\s+task_history\b/i.test(statement));
  // One of them reads what people and events did to the task; like the others it runs once, whatever the number of runs.
  assert.ok(historyQueries.length <= 10, `detail summary keeps history queries constant, saw ${historyQueries.length}`);
});

test('#296: repeated task detail polls reuse legacy header decoding and log scanning until new rows arrive', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-poll-cache','101','development.issue','completed','#296 detail poll cache','done','2026-12-08T08:00:00Z','2026-12-08T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-poll-cache','t-poll-cache','execution',1,1,'2026-12-08T08:00:05Z','2026-12-08T08:05:00Z','succeeded','{}','{}','dev','pi')");
  const legacyText = 'POLL-LEGACY-' + 'L'.repeat(3000) + '-END';
  const ref = await traceEvent(h.store, 't-poll-cache', 'role_run_event', { type: 'message', data: { text: legacyText } }, 'run-poll-cache', 'harness', [], new Date('2026-12-08T08:01:00Z'));
  const id = Number(ref.slice('task_history:'.length));
  const [stored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${id}`;
  const header = JSON.parse(stored.data);
  header.fields = {};
  await h.store.pg.sql`UPDATE task_history SET data=${JSON.stringify(header)} WHERE id=${id}`;

  const trajectories = h.store.trajectories;
  const originalGetBlob = trajectories.getBlob;
  let blobReads = 0;
  trajectories.getBlob = function (...args) { blobReads++; return originalGetBlob.apply(this, args); };
  try {
    const firstWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-cache'));
    assert.equal(firstWait.result.status, 200);
    const firstBlock = firstWait.result.value.role_runs.find(item => item.run_id === 'run-poll-cache');
    assert.deepEqual(firstBlock.steps_summary, { steps: 1, tools: 0, commands: 0, has_error: false });
    const firstReads = blobReads;
    assert.ok(firstReads >= 1, 'the first poll decodes the legacy blob header');

    const secondWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-cache'));
    assert.equal(secondWait.result.status, 200);
    assert.equal(blobReads, firstReads, 'unchanged poll reuses the cached legacy decode');
    assert.ok(!secondWait.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'unchanged poll skips the metadata scan');
    assert.ok(!secondWait.seen.some(statement => /task_history_json\(content\)->>'type' IN/i.test(statement)), 'unchanged poll skips the full task_logs step scan');

    await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at) VALUES
      ('log-poll-new','t-poll-cache','101','run-poll-cache',${JSON.stringify({ type: 'command', command: 'npm run lint', exit_code: 0 })},'2026-12-08T08:01:30Z')`;
    const thirdWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-cache'));
    assert.equal(thirdWait.result.status, 200);
    assert.equal(blobReads, firstReads, 'appended task_logs rows reuse the cached legacy history decode');
    const thirdBlock = thirdWait.result.value.role_runs.find(item => item.run_id === 'run-poll-cache');
    assert.deepEqual(thirdBlock.steps_summary, { steps: 2, tools: 0, commands: 1, has_error: false }, 'new log sequence updates the cached summary');
    const stepLogQueries = thirdWait.seen.filter(statement => /task_history_json\(content\)->>'type' IN/i.test(statement));
    assert.ok(stepLogQueries.length >= 1, 'the new log row is loaded');
    assert.ok(stepLogQueries.every(statement => /seq>\$\d+/.test(statement)), 'new log polls load only rows after the cached max(seq)');
    assert.ok(!thirdWait.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'a task_logs append does not rescan task_history metadata');
  } finally {
    trajectories.getBlob = originalGetBlob;
  }
});

test('#296: active task detail cache incrementally loads appended logs and only the affected run metadata', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-poll-active','101','development.issue','running','#296 active poll cache','work','2026-12-09T08:00:00Z','2026-12-09T08:10:00Z')");
  for (const [id, at] of [['run-poll-old', '2026-12-09T08:00:05Z'], ['run-poll-active', '2026-12-09T08:02:05Z']]) {
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,'t-poll-active','execution',1,1,?,?,'succeeded','{}','{}','dev','pi')", id, at, '2026-12-09T08:05:00Z');
  }
  const legacyRef = await traceEvent(h.store, 't-poll-active', 'role_run_event', { type: 'message', data: { text: 'ACTIVE-OLD-' + 'O'.repeat(3000) } }, 'run-poll-old', 'harness', [], new Date('2026-12-09T08:01:00Z'));
  const legacyId = Number(legacyRef.slice('task_history:'.length));
  const [legacyStored] = await h.store.pg.sql`SELECT data FROM task_history WHERE id=${legacyId}`;
  const legacyHeader = JSON.parse(legacyStored.data);
  legacyHeader.fields = {};
  await h.store.pg.sql`UPDATE task_history SET data=${JSON.stringify(legacyHeader)} WHERE id=${legacyId}`;
  await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
    VALUES('t-poll-active','role_run_event',${JSON.stringify({ type: 'message', data: { text: 'ACTIVE-INITIAL' } })},'2026-12-09T08:03:00Z','run-poll-active','harness')`;

  const trajectories = h.store.trajectories;
  const originalGetBlob = trajectories.getBlob;
  let blobReads = 0;
  trajectories.getBlob = function (...args) { blobReads++; return originalGetBlob.apply(this, args); };
  try {
    const firstWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-active'));
    assert.equal(firstWait.result.status, 200);
    const firstBlock = firstWait.result.value.role_runs.find(item => item.run_id === 'run-poll-active');
    assert.deepEqual(firstBlock.steps_summary, { steps: 1, tools: 0, commands: 0, has_error: false });
    const firstBlobReads = blobReads;
    assert.ok(firstBlobReads >= 1, 'first detail decodes the earlier legacy header');

    await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
      VALUES('log-poll-active','t-poll-active','101','run-poll-active',${JSON.stringify({ type: 'command', command: 'npm test', exit_code: 0 })},'2026-12-09T08:03:10Z')`;
    const logWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-active'));
    assert.equal(logWait.result.status, 200);
    const logBlock = logWait.result.value.role_runs.find(item => item.run_id === 'run-poll-active');
    assert.deepEqual(logBlock.steps_summary, { steps: 2, tools: 0, commands: 1, has_error: false });
    assert.equal(blobReads, firstBlobReads, 'an appended log does not touch earlier run metadata');
    assert.ok(!logWait.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'an appended log skips task_history metadata scans');
    const logStepQueries = logWait.seen.filter(statement => /task_history_json\(content\)->>'type' IN/i.test(statement));
    assert.ok(logStepQueries.some(statement => /seq>\$\d+/.test(statement)), 'the cache loads only the appended log rows');

    await h.store.pg.sql`INSERT INTO task_history(task_id,type,data,created_at,run_id,actor)
      VALUES('t-poll-active','role_run_event',${JSON.stringify({ type: 'message', data: { text: 'ACTIVE-SECOND' } })},'2026-12-09T08:03:20Z','run-poll-active','harness')`;
    const historyWait = await pgStatements(h.store, () => admin('/api/tasks/t-poll-active'));
    assert.equal(historyWait.result.status, 200);
    const historyBlock = historyWait.result.value.role_runs.find(item => item.run_id === 'run-poll-active');
    assert.deepEqual(historyBlock.steps_summary, { steps: 3, tools: 0, commands: 1, has_error: false });
    assert.equal(blobReads, firstBlobReads, 'appending to the active run keeps earlier legacy runs cached');
    assert.ok(historyWait.seen.some(statement => /SELECT DISTINCT run_id FROM task_history/i.test(statement)), 'new history rows identify only affected runs');
    const metaQueries = historyWait.seen.filter(statement => /body_characters|legacy_header/.test(statement));
    assert.ok(metaQueries.length >= 1, 'the affected run metadata is refreshed');
    assert.ok(metaQueries.every(statement => /run_id=\$\d+/.test(statement)), 'history metadata refresh is limited to the affected run');
  } finally {
    trajectories.getBlob = originalGetBlob;
  }
});

test('#296: task detail cache evicts least-recently-used entries at its capacity limit', async t => {
  const { admin, h } = await fixture(t);
  for (let i = 0; i < 33; i++) {
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES(?,'101','development.issue','completed','cache limit','done','2026-12-10T08:00:00Z','2026-12-10T08:10:00Z')", `t-cache-${i}`);
  }
  for (let i = 0; i < 33; i++) {
    const response = await admin(`/api/tasks/t-cache-${i}`);
    assert.equal(response.status, 200, `task ${i}`);
  }
  const evicted = await pgStatements(h.store, () => admin('/api/tasks/t-cache-0'));
  assert.equal(evicted.result.status, 200);
  assert.ok(evicted.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'the oldest task was evicted and rescans metadata');
  const cached = await pgStatements(h.store, () => admin('/api/tasks/t-cache-0'));
  assert.equal(cached.result.status, 200);
  assert.ok(!cached.seen.some(statement => /body_characters|legacy_header/.test(statement)), 'a repeated recent request hits the cache');
});

test('#296: task detail cache does not retain entries over its row size limit', async t => {
  const { admin, h } = await fixture(t);
  await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES('t-cache-big','101','development.issue','completed','cache size limit','done','2026-12-13T08:00:00Z','2026-12-13T08:10:00Z')");
  await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES('run-cache-big','t-cache-big','execution',1,1,'2026-12-13T08:00:05Z','2026-12-13T08:05:00Z','succeeded','{}','{}','dev','pi')");
  await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
    SELECT 'log-cache-big-' || i, 't-cache-big', '101', 'run-cache-big',
      jsonb_build_object('type', 'command', 'command', 'echo ' || i, 'exit_code', 0)::text, '2026-12-13T08:01:00Z'
    FROM generate_series(1, 5001) AS i`;
  const first = await pgStatements(h.store, () => admin('/api/tasks/t-cache-big'));
  assert.equal(first.result.status, 200);
  const block = first.result.value.role_runs.find(item => item.run_id === 'run-cache-big');
  assert.equal(block.steps_summary.steps, 5001);
  const second = await pgStatements(h.store, () => admin('/api/tasks/t-cache-big'));
  assert.equal(second.result.status, 200);
  const fullLogScan = second.seen.some(statement => /FROM task_logs[\s\S]*task_history_json\(content\)->>'type' IN/i.test(statement)
    && !/seq>\$/.test(statement));
  assert.ok(fullLogScan, 'an oversized cache entry is not retained and is rebuilt on the next poll');
});

test('#296: detail cache log snapshot race never duplicates rows across polls', async t => {
  const { admin, h } = await fixture(t);
  for (const id of ['t-race-cold', 't-race-inc']) {
    await seed(h.store, "INSERT INTO tasks(id,repository_id,kind,status,summary,phase,created_at,updated_at) VALUES(?,'101','development.issue','completed','race snapshot','done','2026-12-14T08:00:00Z','2026-12-14T08:10:00Z')", id);
    await seed(h.store, "INSERT INTO task_runs(id,task_id,kind,attempt,revision,started_at,ended_at,status,context_snapshot,config_snapshot,role,harness) VALUES(?,?,'execution',1,1,'2026-12-14T08:00:05Z','2026-12-14T08:05:00Z','succeeded','{}','{}','dev','pi')", `run-${id}`, id);
  }
  await h.store.pg.sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
    VALUES('log-race-inc-1','t-race-inc','101','run-t-race-inc',${JSON.stringify({ type: 'command', command: 'echo first', exit_code: 0 })},'2026-12-14T08:01:00Z')`;
  const originalSql = h.store.pg.sql;
  let armed = null;
  const proxy = new Proxy(originalSql, {
    apply(target, thisArg, args) {
      const result = Reflect.apply(target, target, args);
      if (armed && Array.isArray(args[0]) && args[0].join('').includes('AS history_max')) {
        const run = armed;
        armed = null;
        return (async () => { const value = await result; await run(originalSql); return value; })();
      }
      return result;
    },
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  Object.defineProperty(h.store.pg, 'sql', { configurable: true, get: () => proxy });
  try {
    let coldInjected = false;
    armed = async sql => {
      await sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
        VALUES('log-race-cold','t-race-cold','101','run-t-race-cold',${JSON.stringify({ type: 'command', command: 'echo cold', exit_code: 0 })},'2026-12-14T08:01:00Z')`;
      coldInjected = true;
    };
    const coldFirst = await admin('/api/tasks/t-race-cold');
    assert.equal(coldFirst.status, 200);
    assert.equal(coldInjected, true, 'the row was inserted after the cold version snapshot');
    assert.deepEqual(coldFirst.value.role_runs[0].steps_summary, { steps: 1, tools: 0, commands: 1, has_error: false },
      'the cold response includes the raced row once and advances its cursor');
    for (let i = 0; i < 3; i++) {
      const response = await admin('/api/tasks/t-race-cold');
      assert.equal(response.status, 200);
      assert.deepEqual(response.value.role_runs[0].steps_summary, { steps: 1, tools: 0, commands: 1, has_error: false },
        `cold race row stays counted once on poll ${i + 1}`);
    }

    const incFirst = await admin('/api/tasks/t-race-inc');
    assert.equal(incFirst.status, 200);
    assert.deepEqual(incFirst.value.role_runs[0].steps_summary, { steps: 1, tools: 0, commands: 1, has_error: false });
    await originalSql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
      VALUES('log-race-inc-2','t-race-inc','101','run-t-race-inc',${JSON.stringify({ type: 'command', command: 'echo second', exit_code: 0 })},'2026-12-14T08:01:10Z')`;
    let incInjected = false;
    armed = async sql => {
      await sql`INSERT INTO task_logs(id,task_id,repository_id,run_id,content,created_at)
        VALUES('log-race-inc-3','t-race-inc','101','run-t-race-inc',${JSON.stringify({ type: 'command', command: 'echo third', exit_code: 0 })},'2026-12-14T08:01:20Z')`;
      incInjected = true;
    };
    const incSecond = await admin('/api/tasks/t-race-inc');
    assert.equal(incSecond.status, 200);
    assert.equal(incInjected, true, 'the third row was inserted after the incremental version snapshot');
    assert.deepEqual(incSecond.value.role_runs[0].steps_summary, { steps: 3, tools: 0, commands: 3, has_error: false },
      'incremental load includes the raced row once and advances its cursor');
    const incThird = await admin('/api/tasks/t-race-inc');
    assert.equal(incThird.status, 200);
    assert.deepEqual(incThird.value.role_runs[0].steps_summary, { steps: 3, tools: 0, commands: 3, has_error: false },
      'the raced row is not appended again on the next poll');
    const incFourth = await admin('/api/tasks/t-race-inc');
    assert.equal(incFourth.status, 200);
    assert.deepEqual(incFourth.value.role_runs[0].steps_summary, { steps: 3, tools: 0, commands: 3, has_error: false });
  } finally {
    delete h.store.pg.sql;
  }
});
