import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Database, databaseConfigFromEnv, DEFAULT_DATABASE_MAX_PIPELINE, DEFAULT_DATABASE_POOL_MAX, isRetryable } from '../../../../dist/db/database.js';
import { MemoryView } from '../../../../dist/db/memory-view.js';
import { Notifications } from '../../../../dist/db/notify.js';
import { testDatabase } from '../../../fixtures/postgres.mjs';

async function open(t, options = {}) {
  // No `t` for the fixture: the pool has to close before the database is dropped.
  const { url, drop } = await testDatabase(null, { empty: true });
  const lines = [];
  const db = new Database({ url, applicationName: 'db-test', log: line => lines.push(line), ...options });
  t.after(async () => { await db.close(); await drop(); });
  await db.sql`CREATE TABLE items(id text PRIMARY KEY, n integer NOT NULL DEFAULT 0)`;
  return { db, lines, url };
}
// Resolves once `parties` callers have arrived, so two transactions can be lined up at a chosen point.
const barrier = parties => { let release; const all = new Promise(resolve => { release = resolve; }); let arrived = 0; return () => { if (++arrived === parties) release(); return all; }; };

test('int8 comes back as a number, one beyond 2^53 as an error; time zone is UTC and timestamptz is a Date', async t => {
  const { db } = await open(t);
  const [row] = await db.sql`SELECT 9007199254740991::int8 AS max, count(*) AS rows, now() AS at, current_setting('TimeZone') AS zone FROM items`;
  assert.equal(row.max, Number.MAX_SAFE_INTEGER);
  assert.equal(row.rows, 0);
  assert.ok(row.at instanceof Date);
  assert.equal(row.zone, 'UTC');
  await assert.rejects(db.sql`SELECT 9007199254740992::int8 AS big`, RangeError);
});

test('a function using db.sql joins the transaction of its caller, and a rollback takes its writes back', async t => {
  const { db } = await open(t);
  const insert = id => db.sql`INSERT INTO items(id) VALUES (${id})`;
  const backend = async () => (await db.sql`SELECT pg_backend_pid() AS pid`)[0].pid;
  await db.transaction(async tx => {
    await insert('a');
    assert.equal(db.inTransaction, true);
    assert.equal(await backend(), (await tx`SELECT pg_backend_pid() AS pid`)[0].pid);
  });
  await assert.rejects(db.transaction(async () => { await insert('b'); throw new Error('boom'); }), /boom/);
  assert.equal(db.inTransaction, false);
  assert.deepEqual((await db.sql`SELECT id FROM items ORDER BY id`).map(r => r.id), ['a']);
});

test('a sibling cannot commit writes or hooks into an open savepoint that later rolls back', async t => {
  const { db } = await open(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const hooks = [], pending = [];
  await db.transaction(async () => {
    const first = db.transaction(async sql => {
      await sql`INSERT INTO items(id) VALUES ('first')`;
      await db.afterCommit(() => hooks.push('first'));
      db.beforeCommit(async rows => pending.push(...rows), 'first');
      started.resolve();
      await release.promise;
      throw new Error('rollback first');
    });
    await started.promise;
    try {
      await assert.rejects(db.transaction(async sql => {
        await sql`INSERT INTO items(id) VALUES ('sibling')`;
        await db.afterCommit(() => hooks.push('sibling'));
      }), /overlapping sibling savepoints/);
    } finally {
      release.resolve();
      await assert.rejects(first, /rollback first/);
    }
    await db.transaction(() => db.transaction(async sql => {
      await sql`INSERT INTO items(id) VALUES ('kept')`;
      await db.afterCommit(() => hooks.push('kept'));
      db.beforeCommit(async rows => pending.push(...rows), 'kept');
    }));
  });
  assert.deepEqual((await db.sql`SELECT id FROM items`).map(row => row.id), ['kept']);
  assert.deepEqual(hooks, ['kept']);
  assert.deepEqual(pending, ['kept']);
});

test('a failed post-commit refresh fails closed and recovers without a second write, stop cancels retries', async t => {
  const { db } = await open(t);
  await db.sql`INSERT INTO items(id,n) VALUES ('node',1)`;
  const recovered = Promise.withResolvers();
  let fail = false, reads = 0;
  class View extends MemoryView {
    async read(sql) {
      reads++;
      if (fail) throw new Error('transient read failure');
      const [row] = await sql`SELECT n FROM items WHERE id='node'`;
      return () => { this.value = row.n; };
    }
    get() { this.ready(); return this.value; }
    notified() { recovered.resolve(); }
  }
  const view = new View(db, 'items', ['nodes'], 'fixture');
  await view.refreshAll();
  assert.equal(view.get(), 1);
  fail = true;
  await db.transaction(async sql => {
    await sql`UPDATE items SET n=2`;
    await view.changed('nodes', ['node']);
  });
  assert.throws(() => view.get(), /stale/);
  fail = false;
  const timeout = setTimeout(() => recovered.reject(new Error('view did not refresh')), 5000);
  try { await recovered.promise; } finally { clearTimeout(timeout); }
  assert.equal(view.get(), 2);
  fail = true;
  await assert.rejects(view.refreshAll(), /transient/);
  const before = reads;
  await view.stop();
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(reads, before);
});

test('a nested transaction is a savepoint: its failure undoes only its own writes and drops only its own hooks', async t => {
  const { db } = await open(t);
  const ran = [];
  await db.transaction(async () => {
    await db.sql`INSERT INTO items(id) VALUES ('outer')`;
    await db.afterCommit(() => ran.push('outer'));
    await db.transaction(async () => {
      await db.sql`INSERT INTO items(id) VALUES ('kept')`;
      await db.afterCommit(() => ran.push('kept'));
    });
    await assert.rejects(db.transaction(async () => {
      await db.sql`INSERT INTO items(id) VALUES ('undone')`;
      await db.afterCommit(() => ran.push('undone'));
      throw new Error('inner');
    }), /inner/);
    assert.deepEqual(ran, [], 'hooks wait for the outermost commit');
  });
  assert.deepEqual(ran, ['outer', 'kept']);
  assert.deepEqual((await db.sql`SELECT id FROM items ORDER BY id`).map(r => r.id), ['kept', 'outer']);
});

test('a gathering hook runs once per commit with everything added to it, in the place of its first registration', async t => {
  const { db } = await open(t);
  const ran = [], key = {};
  const gather = item => db.afterCommitGather(key, () => [], batch => batch.push(item), batch => ran.push(batch.join('+')));
  await db.transaction(async () => {
    await gather('a');
    await db.afterCommit(() => ran.push('plain'));
    await db.transaction(async () => { await gather('b'); });
    // A savepoint that rolls back keeps what it added to an outer hook, and drops a hook it registered itself.
    await assert.rejects(db.transaction(async () => { await gather('c'); throw new Error('inner'); }), /inner/);
  });
  assert.deepEqual(ran, ['a+b+c', 'plain']);
  ran.length = 0;
  await db.transaction(async () => {
    await assert.rejects(db.transaction(async () => { await gather('x'); throw new Error('inner'); }), /inner/);
    await gather('y');
  });
  await gather('now');
  assert.deepEqual(ran, ['y', 'now']);
});

test('afterCommit hooks do not run when the transaction rolls back; outside one they run at once; a failing hook is logged', async t => {
  const { db, lines } = await open(t);
  const ran = [];
  await assert.rejects(db.transaction(async () => { await db.afterCommit(() => ran.push('rolled back')); throw new Error('no'); }), /no/);
  await db.afterCommit(() => ran.push('now'));
  await db.transaction(async () => { await db.afterCommit(() => { throw new Error('hook broke'); }); await db.afterCommit(() => ran.push('after broken')); });
  assert.deepEqual(ran, ['now', 'after broken']);
  assert.match(lines.join('\n'), /afterCommit hook failed: Error: hook broke/);
});

test('beforeCommit writes what a transaction queued in one call per writer before it commits; a rolled-back savepoint drops its items', async t => {
  const { db } = await open(t);
  const calls = [], ids = async () => (await db.sql`SELECT id FROM items ORDER BY id`).map(row => row.id);
  const write = async queued => { calls.push(queued); await db.sql`INSERT INTO items ${db.sql(queued.map(id => ({ id })))}`; };
  await db.transaction(async () => {
    db.beforeCommit(write, 'a');
    await assert.rejects(db.transaction(async () => { db.beforeCommit(write, 'dropped'); throw new Error('inner'); }), /inner/);
    await db.transaction(async () => { db.beforeCommit(write, 'b'); });
    assert.deepEqual(calls, [], 'nothing is written before the callback returns');
  });
  assert.deepEqual(calls, [['a', 'b']]);
  assert.deepEqual(await ids(), ['a', 'b']);
  // The queued write is part of the transaction: its failure rolls the transaction back, and a rollback never writes it.
  await assert.rejects(db.transaction(async tx => {
    await tx`INSERT INTO items(id) VALUES ('c')`;
    db.beforeCommit(async () => { throw new Error('write failed'); }, 'x');
  }), /write failed/);
  await assert.rejects(db.transaction(async () => { db.beforeCommit(write, 'd'); throw new Error('boom'); }), /boom/);
  assert.deepEqual(await ids(), ['a', 'b']);
  assert.equal(db.canQueue, false);
  assert.throws(() => db.beforeCommit(write, 'e'), /outside a transaction that may write/);
  await db.transaction(async () => { assert.equal(db.canQueue, false); assert.throws(() => db.beforeCommit(write, 'f'), /outside a transaction that may write/); }, { readOnly: true });
});

test('outside() writes on the pool, so the write survives a rollback of the surrounding transaction', async t => {
  const { db } = await open(t);
  await assert.rejects(db.transaction(async () => {
    await db.sql`INSERT INTO items(id) VALUES ('in')`;
    await db.outside(() => db.sql`INSERT INTO items(id) VALUES ('out')`);
    throw new Error('rollback');
  }), /rollback/);
  assert.deepEqual((await db.sql`SELECT id FROM items`).map(r => r.id), ['out']);
});

test('serializable transactions that conflict are retried until the invariant holds (write skew)', async t => {
  const { db } = await open(t);
  await db.sql`INSERT INTO items(id, n) VALUES ('alice', 1), ('bob', 1)`;
  // Each one takes itself off call if someone else is still on call. Run at the same time without serializable
  // isolation, both would go off call.
  const meet = barrier(2);
  let attempts = 0;
  const offCall = who => db.serializable(async tx => {
    const first = ++attempts <= 2;
    const [{ on }] = await tx`SELECT count(*) AS on FROM items WHERE n = 1`;
    if (first) await meet();
    if (on >= 2) await tx`UPDATE items SET n = 0 WHERE id = ${who}`;
  });
  await Promise.all([offCall('alice'), offCall('bob')]);
  assert.ok(attempts >= 3, `one transaction ran again (attempts ${attempts})`);
  assert.equal((await db.sql`SELECT count(*) AS on FROM items WHERE n = 1`)[0].on, 1);
});

test('a deadlock is retried in read committed too', async t => {
  const { db } = await open(t);
  await db.sql`INSERT INTO items(id) VALUES ('x'), ('y')`;
  const meet = barrier(2);
  let attempts = 0;
  const both = (first, second) => db.transaction(async tx => {
    const initial = ++attempts <= 2;
    await tx`UPDATE items SET n = n + 1 WHERE id = ${first}`;
    if (initial) await meet();
    await tx`UPDATE items SET n = n + 1 WHERE id = ${second}`;
  });
  await Promise.all([both('x', 'y'), both('y', 'x')]);
  assert.equal(attempts, 3);
  assert.deepEqual((await db.sql`SELECT n FROM items ORDER BY id`).map(r => r.n), [2, 2]);
});

test('other errors are not retried', async t => {
  const { db } = await open(t);
  let attempts = 0;
  await assert.rejects(db.transaction(async tx => { attempts++; await tx`INSERT INTO items(id) VALUES (NULL)`; }), error => error.code === '23502' && !isRetryable(error));
  assert.equal(attempts, 1);
});

test('the statement timeout and the idle-in-transaction timeout end what runs too long', async t => {
  const { db } = await open(t, { statementTimeoutMs: 100, idleInTransactionTimeoutMs: 200 });
  await assert.rejects(db.sql`SELECT pg_sleep(2)`, error => error.code === '57014');
  // A transaction that waits on something other than the database is ended by the server.
  await assert.rejects(db.transaction(async tx => { await tx`SELECT 1`; await new Promise(resolve => setTimeout(resolve, 600)); await tx`SELECT 1`; }));
  assert.equal((await db.sql`SELECT 1 AS one`)[0].one, 1, 'the pool recovers');
});

test('a notification sent in a transaction arrives after the commit, and never after a rollback', async t => {
  const { db } = await open(t);
  const notifications = new Notifications(db), got = [];
  let listened = 0, wake;
  const unlisten = await notifications.listen('work', payload => { got.push(payload); wake?.(); }, () => listened++);
  assert.equal(listened, 1);
  await assert.rejects(db.transaction(async () => { await notifications.notify('work', 'rolled back'); throw new Error('no'); }), /no/);
  const arrived = new Promise(resolve => { wake = resolve; });
  await db.transaction(async () => {
    await notifications.notify('work', 'committed');
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(got, [], 'nothing before the commit');
  });
  await arrived;
  assert.deepEqual(got, ['committed']);
  // A second consumer on the same channel shares the connection and still learns that it listens.
  let second = 0;
  const unlistenSecond = await notifications.listen('work', () => {}, () => second++);
  assert.equal(second, 1);
  await unlistenSecond();
  await unlisten();
});

test('databaseConfigFromEnv reads the prefixed variables and rejects bad numbers', () => {
  assert.throws(() => databaseConfigFromEnv('BOT', {}), /BOT_DATABASE_URL is not set/);
  assert.deepEqual(databaseConfigFromEnv('MANAGER', { MANAGER_DATABASE_URL: 'postgres://m@db/m', MANAGER_DATABASE_PASSWORD_FILE: '/keys/pw', MANAGER_DATABASE_POOL_MAX: '4' }), {
    url: 'postgres://m@db/m', passwordFile: '/keys/pw', applicationName: 'bot-manager', max: 4, statementTimeoutMs: undefined, idleInTransactionTimeoutMs: undefined,
  });
  assert.throws(() => databaseConfigFromEnv('BOT', { BOT_DATABASE_URL: 'postgres://x', BOT_DATABASE_POOL_MAX: '-1' }), /BOT_DATABASE_POOL_MAX must be a non-negative integer/);
});

test('a failed first LISTEN releases all subscribers and cannot signal a replacement', async () => {
  const calls = [], delivered = [];
  const notifications = new Notifications({ pool: { async listen(channel, notify, ready) {
    calls.push({ notify, ready });
    if (calls.length === 1) throw new Error('disconnected');
    ready();
    return { async unlisten() { delivered.push('stopped'); } };
  } } });
  const listen = () => notifications.listen('work', payload => delivered.push(payload), () => delivered.push('ready'));
  await Promise.all([assert.rejects(listen(), /disconnected/), assert.rejects(listen(), /disconnected/)]);
  assert.equal(calls.length, 1);
  const stop = await listen();
  calls[0].ready();
  calls[0].notify('obsolete');
  calls[1].notify('current');
  await notifications.close();
  await stop();
  assert.deepEqual(delivered, ['ready', 'current', 'stopped']);
});

test('a nested transaction cannot silently weaken serializability or discard its parent hooks', async t => {
  for (const size of ['0', '1']) assert.throws(() => databaseConfigFromEnv('BOT', {
    BOT_DATABASE_URL: 'postgres://x', BOT_DATABASE_POOL_MAX: size,
  }), /at least 2/);
  const { db } = await open(t), entered = Promise.withResolvers(), release = Promise.withResolvers(), events = [];
  await db.transaction(async () => {
    await assert.rejects(db.serializable(async () => {}), /serializable outer/);
    const child = db.transaction(async () => {
      await db.afterCommit(() => events.push('child'));
      entered.resolve();
      await release.promise;
      throw new Error('rollback');
    });
    await entered.promise;
    await db.afterCommit(() => events.push('parent'));
    release.resolve();
    await assert.rejects(child, /rollback/);
  });
  assert.deepEqual(events, ['parent']);
});

test('notification listeners registered or notified from inside a transaction run outside that transaction ALS', async t => {
  const { db } = await open(t);
  const notifications = new Notifications(db);
  t.after(() => notifications.close());

  const listenTxStates = [];
  const notifyTxStates = [];
  const notifyDone = Promise.withResolvers();
  const secondListenDone = Promise.withResolvers();
  let unlistenFirst, unlistenSecond;

  await db.transaction(async () => {
    assert.equal(db.inTransaction, true);
    unlistenFirst = await notifications.listen(
      'tx_ctx_check',
      payload => {
        notifyTxStates.push({ payload, inTx: db.inTransaction });
        void db.sql`SELECT 1 AS ok`.then(() => notifyDone.resolve(), err => notifyDone.reject(err));
      },
      () => {
        listenTxStates.push({ consumer: 'first', inTx: db.inTransaction });
      },
    );
    // Registering a second consumer while already listening runs onListen immediately; it must still detach from the tx.
    unlistenSecond = await notifications.listen(
      'tx_ctx_check',
      () => {},
      () => {
        listenTxStates.push({ consumer: 'second', inTx: db.inTransaction });
        void db.sql`SELECT 1 AS ok`.then(() => secondListenDone.resolve(), err => secondListenDone.reject(err));
      },
    );
    await notifications.notify('tx_ctx_check', 'after-commit');
  });

  await Promise.all([notifyDone.promise, secondListenDone.promise]);
  await unlistenSecond();
  await unlistenFirst();
  assert.deepEqual(listenTxStates, [
    { consumer: 'first', inTx: false },
    { consumer: 'second', inTx: false },
  ]);
  assert.deepEqual(notifyTxStates, [{ payload: 'after-commit', inTx: false }]);
});

test('#479 default max_pipeline=1 prevents a slow query from head-of-line blocking concurrent short queries on the pool', async t => {
  assert.equal(DEFAULT_DATABASE_MAX_PIPELINE, 1);
  assert.equal(databaseConfigFromEnv('BOT', { BOT_DATABASE_URL: 'postgres://x', BOT_DATABASE_MAX_PIPELINE: '4' }).maxPipeline, 4);
  assert.throws(() => databaseConfigFromEnv('BOT', { BOT_DATABASE_URL: 'postgres://x', BOT_DATABASE_MAX_PIPELINE: '0' }), /at least 1/);
  assert.throws(() => databaseConfigFromEnv('BOT', { BOT_DATABASE_URL: 'postgres://x', BOT_DATABASE_MAX_PIPELINE: '-2' }), /non-negative integer/);

  // Pool of size 2: one connection runs a slow query while 24 concurrent short queries arrive at the same time.
  // With max_pipeline=1 (default), none of the short queries may be pipelined behind the sleeping backend;
  // every short query runs on the second connection and finishes well before the slow query ends.
  const { db } = await open(t, { max: 2 });
  // Warm both connections so connection setup time does not skew the timing comparison.
  const warmPids = await Promise.all([
    db.sql`SELECT pg_backend_pid() AS pid, pg_sleep(0.05)`,
    db.sql`SELECT pg_backend_pid() AS pid, pg_sleep(0.05)`,
  ]);
  assert.equal(new Set(warmPids.map(r => r[0].pid)).size, 2, 'pool should open both connections');

  const startedAt = performance.now();
  let slowFinishedAt = 0;
  const slowPromise = db.sql`SELECT pg_backend_pid() AS pid, pg_sleep(1.2)`.then(rows => {
    slowFinishedAt = performance.now() - startedAt;
    return rows[0].pid;
  });

  // Give the slow query a brief tick to dispatch onto connection #1 before launching the burst of short queries.
  await new Promise(resolve => setTimeout(resolve, 60));

  const shortStart = performance.now();
  const shortResults = await Promise.all(
    Array.from({ length: 24 }, (_, idx) =>
      db.sql`SELECT pg_backend_pid() AS pid, ${idx}::int AS idx`.then(rows => ({
        pid: rows[0].pid,
        idx: rows[0].idx,
        elapsedMs: performance.now() - shortStart,
      })),
    ),
  );
  const shortBatchElapsedMs = performance.now() - shortStart;
  const slowPid = await slowPromise;

  assert.equal(shortResults.length, 24);
  assert.ok(
    shortResults.every(r => r.pid !== slowPid),
    `short queries must not pipeline onto slow backend ${slowPid}: ${JSON.stringify(shortResults.map(r => r.pid))}`,
  );
  assert.ok(
    shortBatchElapsedMs < 800,
    `short query burst took ${shortBatchElapsedMs.toFixed(1)}ms (slow query took ${slowFinishedAt.toFixed(1)}ms); expected no head-of-line blocking`,
  );
});

test('#549 default control-plane database pool max is 32 and explicit BOT_DATABASE_POOL_MAX override takes precedence', async t => {
  assert.equal(DEFAULT_DATABASE_POOL_MAX, 32);
  assert.equal(databaseConfigFromEnv('BOT', { BOT_DATABASE_URL: 'postgres://x' }).max, undefined);
  assert.equal(databaseConfigFromEnv('BOT', { BOT_DATABASE_URL: 'postgres://x', BOT_DATABASE_POOL_MAX: '48' }).max, 48);

  const { db: defaultDb } = await open(t);
  assert.equal(defaultDb.pool.options.max, 32);

  const { db: overrideDb } = await open(t, { max: 12 });
  assert.equal(overrideDb.pool.options.max, 12);
});
